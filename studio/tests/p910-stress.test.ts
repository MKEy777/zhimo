import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import Fastify from 'fastify'
import { noteSearchRows, registerAnnotations } from '../server/annotations/index.js'
import { extractAndVerifyArchive, writeArchive } from '../server/backup/archive.js'
import { createCleanSnapshot } from '../server/backup/snapshot.js'
import { verifyAndPrepareRestoredDir } from '../server/backup/verify.js'
import { inspectBook } from '../server/ingest/index.js'
import { validateReferences } from '../server/library/index.js'
import { registerReader } from '../server/reader.js'
import { traceResearchFinding } from '../server/reading-agent/research.js'
import { verifyCitationInBundle } from '../server/reading-agent/search.js'
import { sampleBundle } from '../server/sample.js'
import { registerSearch } from '../server/search/index.js'
import type { ResearchArchive, TopicSynthesis } from '../shared/archive.js'
import type { SearchResponse } from '../shared/search.js'
import type { ReadingBundle, SourcePage } from '../shared/types.js'

async function scratch(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'zhimo-stress-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }))
  return root
}

function searchable(t: TestContext, bundles: ReadingBundle[]) {
  const app = Fastify()
  const db = new DatabaseSync(':memory:')
  t.after(async () => { await app.close(); db.close() })
  const lookup = registerReader(app, db, bundles)
  registerSearch(app, lookup, () => [], { ftsMode: 'memory' })
  async function search(id: string, query: string, scope: string) {
    const res = await app.inject({ method: 'POST', url: '/api/groups/' + id + '/search', payload: { query, scope } })
    assert.equal(res.statusCode, 200, res.body.slice(0, 150))
    return res.json<SearchResponse>()
  }
  return { app, search }
}

test('P9.10 百万字原稿导入后可从首、中、尾检索并定位到同一行', async t => {
  const path = join(await scratch(t), '长篇.txt')
  const body = '积累材料，再逐一核实原句。'.repeat(20)
  const records = Array.from({ length: 4096 }, (_, i) => body + '𠀀校勘编号' + i + '完')
  assert.ok(body.length * records.length >= 1_000_000)
  await writeFile(path, '\ufeff' + records.join('\r\n\r\n'))
  const inspected = await inspectBook(path, '长篇.txt')
  assert.equal(inspected.blocks.length, records.length)
  assert.ok(inspected.blocks.every((block, i) => block.text === records[i] && block.line === 2 * i + 1))
  const bundle = sampleBundle()
  bundle.sources.push({ id: 'long', bookId: 'xun', title: '长篇', blocks: inspected.blocks })
  const { app, search } = searchable(t, [bundle])
  for (const index of [0, 2048, 4095]) {
    const query = '𠀀校勘编号' + index + '完'
    const result = await search(bundle.group.id, query, 'source')
    assert.equal(result.totalMatches, 1)
    const target = result.items[0].target
    assert.ok(target.kind === 'source')
    assert.deepEqual([target.sourceId, target.block, target.from], ['long', index, body.length])
    const page = (await app.inject('/api/groups/learning/sources/long?at=' + index)).json<SourcePage>()
    assert.equal(page.total, records.length)
    assert.equal(page.blocks[index - page.start].text.slice(target.from, target.to), query)
  }
})

function researchBundle(size: number) {
  const bundle = sampleBundle()
  const { group } = bundle
  group.hasResearch = true
  group.format = 'reader'
  for (const concept of group.concepts) concept.links = []
  const { boat, ask } = group.citations
  const archive: ResearchArchive = {
    version: 1, citations: { boat, ask }, entries: [], findings: [], claims: [],
    coverage: { core: size * 2, complete: size * 2, written: 0, checked: size * 2,
      processed: 0, candidates: 0, findings: size, bilateral: size, unresolved: 0 },
  }
  for (let i = 0; i < size; i++) {
    const left = 'left-' + i
    const right = 'right-' + i
    const id = 'finding-' + i
    const topicId = 'topic-' + i
    archive.claims!.push(
      { id: left, core: true, bookId: 'xun', proposition: '借舟渡河', citations: ['boat'] },
      { id: right, core: true, bookId: 'han', proposition: '求师解惑', citations: ['ask'] },
    )
    const explanation = '比较对象不同，保留各书前提。论证码' + i + '终'
    archive.findings.push({ id, left, right, topicId, explanation, type: '不可比',
      leftRef: 'boat', rightRef: 'ask', adopted: false })
    const topic: TopicSynthesis = {
      id: topicId, title: '问题 ' + i, kind: 'topic', bookIds: ['xun', 'han'], findingIds: [id],
      related: ['topic-' + (i % 2 === 0 ? i + 1 : i - 1)], locations: [{ chapterId: 'borrow', blockId: 'opening' }],
      sections: [{ title: '对照', lines: [{ findingId: id, text: explanation, claimIds: [left, right], citations: ['boat', 'ask'] }] }],
    }
    archive.entries.push(topic)
  }
  bundle.researchArchive = archive
  return bundle
}

test('P9.10 批量校验 512 条命题和 256 组双侧依据，损坏任何一端均拦截', () => {
  const bundle = researchBundle(256)
  validateReferences(bundle)
  const corruptions: Record<string, (data: ResearchArchive) => void> = {
    '命题错书': data => { data.claims![0].bookId = 'han' },
    '引用偏移': data => { data.citations.boat.offset++ },
    '正文失联': data => { data.entries[255].locations[0].blockId = 'lost' },
    '反向链接': data => { data.entries[100].related = [] },
    '覆盖统计': data => { data.coverage.complete-- },
    '证据单侧': data => { data.entries[8].sections[0].lines[0].citations.pop() },
    '引文串侧': data => { data.findings[67].rightRef = 'boat' },
    '命题串侧': data => { data.entries[30].sections[0].lines[0].claimIds = ['left-30', 'right-31'] },
    '判断串入另一专题': data => { data.entries[42].sections[0].lines[0].findingId = 'finding-43' },
    '重复判断索引': data => { (data.entries[3] as TopicSynthesis).findingIds.push('finding-3') },
  }
  for (const [label, mutate] of Object.entries(corruptions)) {
    const copy = structuredClone(bundle)
    mutate(copy.researchArchive!)
    assert.throws(() => validateReferences(copy), /研究资料校验失败|引文无法定位/, label)
  }
})

test('P9.10 跨书对照区分确定和未决，逐侧追溯后拒绝虚报采用与漏报未决', () => {
  const bundle = researchBundle(48)
  const data = bundle.researchArchive!
  for (const [i, finding] of data.findings.entries()) {
    finding.type = i % 3 === 0 ? '未决' : i % 3 === 1 ? '冲突' : '不可比'
  }
  data.coverage.findings = data.coverage.bilateral = 32
  data.coverage.unresolved = 16
  validateReferences(bundle)
  for (const finding of data.findings) {
    const trace = traceResearchFinding(bundle, finding.id)
    assert.ok(trace.ok)
    assert.equal(trace.value.finding.type, finding.type)
    for (const [side, book] of [[trace.value.left, 'xun'], [trace.value.right, 'han']] as const) {
      assert.ok('bookId' in side)
      assert.equal(side.bookId, book)
      assert.ok(verifyCitationInBundle(bundle, { citationId: side.reference.citationId }).verified)
    }
  }
  data.findings[0].adopted = true
  assert.throws(() => validateReferences(bundle), /未决/)
  data.findings[0].adopted = false
  data.coverage.unresolved = 15
  assert.throws(() => validateReferences(bundle), /统计/)
})

test('P9.10 相同条目编号跨 24 个书组、12288 个专题及同名概念检索时保持隔离', async t => {
  const groups = Array.from({ length: 24 }, (_, i) => {
    const bundle = researchBundle(512)
    bundle.group.id = 'g-' + i
    bundle.researchArchive!.entries[511].title = '本组专题' + i + '终'
    bundle.group.concepts.push(...Array.from({ length: 512 }, (_, n) => ({
      ...bundle.group.concepts[0], id: 'word-' + n, title: '同名术语' + n + '终', aliases: [],
    })))
    validateReferences(bundle)
    return bundle
  })
  const { search } = searchable(t, groups)
  const durations: number[] = []
  for (const [i, bundle] of groups.entries()) {
    const start = performance.now()
    const here = await search(bundle.group.id, '本组专题' + i + '终', 'research')
    durations.push(performance.now() - start)
    assert.equal(here.totalMatches, 1)
    assert.equal(here.items[0].entryId, 'topic-511')
    const other = await search(bundle.group.id, '本组专题' + ((i + 1) % groups.length) + '终', 'research')
    assert.equal(other.totalMatches, 0)
    const concept = await search(bundle.group.id, '同名术语511终', 'concept')
    assert.equal(concept.totalMatches, 1)
  }
  durations.sort((a, b) => a - b)
  t.diagnostic('各组首次专题检索 P95 ' + durations[Math.ceil(durations.length * .95) - 1].toFixed(1) + ' ms')
})

test('P9.10 连续五代备份恢复，每轮重开后保留累积笔记、阅读位置及同一操作回执', async t => {
  const root = await scratch(t)
  let current = join(root, 'start')
  await mkdir(current)
  let expected: ReturnType<typeof noteSearchRows> = []
  for (let round = 0; round <= 5; round++) {
    const app = Fastify()
    const db = new DatabaseSync(join(current, 'studio.sqlite3'))
    const bundle = sampleBundle()
    try {
      const getBundle = registerReader(app, db, [bundle])
      registerAnnotations(app, db, getBundle)
      assert.deepEqual(noteSearchRows(db, 'learning'), expected)
      if (round) assert.equal(getBundle('learning')!.group.progress?.percent, round * 10)
      if (round === 5) break
      const url = '/api/groups/learning/annotations'
      for (let i = 0; i < 50; i++) {
        const payload = { opId: 'stress-' + round + '-' + i, kind: 'note', body: '笔记𠀀' + round + '/' + i, target: null }
        const created = await app.inject({ method: 'POST', url, payload })
        assert.equal(created.statusCode, 201, created.body.slice(0, 150))
        const repeat = await app.inject({ method: 'POST', url, payload })
        assert.equal(repeat.statusCode, 200)
        assert.equal(repeat.json().replayed, true)
        assert.equal(repeat.json().item.id, created.json().item.id)
      }
      expected = noteSearchRows(db, 'learning')
      assert.equal(expected.length, (round + 1) * 50)
      const saved = await app.inject({ method: 'PUT', url: '/api/groups/learning/progress',
        payload: { chapterId: 'borrow', blockId: 'opening', offset: round, percent: (round + 1) * 10 } })
      assert.equal(saved.statusCode, 200)
      const snapshot = await createCleanSnapshot(db, current, join(root, 'stage-' + round), { projectRoot: join(root, 'projects') })
      const outputPath = join(root, round + '.zmbak')
      await writeArchive({ ...snapshot, outputPath })
      current = join(root, 'restore-' + round)
      await extractAndVerifyArchive(outputPath, { targetDir: current })
      await verifyAndPrepareRestoredDir(current)
    } finally {
      await app.close()
      db.close()
    }
  }
})

test('P9.10 开关 30 次并交替阅读两组，旧页面进度和重复笔记请求不能覆盖新状态', async t => {
  const file = join(await scratch(t), 'history.sqlite3')
  const positions = [0, 0]
  const counts = [0, 0]
  for (let i = 0; i <= 30; i++) {
    const db = new DatabaseSync(file)
    const app = Fastify()
    try {
      const books = [sampleBundle(), sampleBundle()]
      books[1].group.id = 'second'
      const getBundle = registerReader(app, db, books)
      registerAnnotations(app, db, getBundle)
      for (const [index, { group }] of books.entries()) {
        assert.equal(group.progress?.percent ?? 0, positions[index])
        const notes = noteSearchRows(db, group.id)
        assert.equal(notes.length, counts[index])
        assert.ok(notes.every(n => n.body.startsWith(group.id + '/')))
      }
      if (i === 30) break
      const index = i % 2
      const { id } = books[index].group
      const base = '/api/groups/' + id
      const position = { chapterId: 'borrow', blockId: 'opening', offset: 1, percent: i + 1, sampledAt: 1000 + i }
      for (const payload of [position, { ...position, percent: 99, sampledAt: 1 }]) {
        const response = await app.inject({ method: 'PUT', url: base + '/progress', payload })
        assert.equal(response.statusCode, 200)
        assert.equal(response.json().percent, position.percent)
      }
      positions[index] = position.percent
      for (const hidden of [false, true]) {
        const payload = { kind: 'note', opId: 'repeat-' + i + '-' + hidden, target: null, private: hidden,
          body: (hidden ? '私密' : id) + '/' + i }
        const res = await app.inject({ method: 'POST', url: base + '/annotations', payload })
        assert.equal(res.statusCode, 201)
        const replay = await app.inject({ method: 'POST', url: base + '/annotations', payload })
        assert.equal(replay.json().item.id, res.json().item.id)
      }
      counts[index]++
    } finally {
      await app.close()
      db.close()
    }
  }
})
