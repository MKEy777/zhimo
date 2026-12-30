import assert from 'node:assert/strict'
import { test } from 'node:test'
import Fastify from 'fastify'
import type { ResearchArchive } from '../shared/archive.js'
import type { ReadingTarget } from '../shared/location.js'
import type { SearchResponse } from '../shared/search.js'
import type { ReadingBundle } from '../shared/types.js'
import { registerSearch } from '../server/search/index.js'
import { computeDynamicRevision } from '../server/search/revision.js'

function bundle(options: { hasResearch?: boolean; archive?: ResearchArchive; readerText?: string }): ReadingBundle {
  return {
    researchArchive: options.archive,
    sources: [],
    group: {
      id: 'g-research',
      title: '合读',
      description: '',
      sample: false,
      format: 'reader',
      hasResearch: options.hasResearch,
      books: [
        { id: 'a', title: '甲书', author: '甲' },
        { id: 'b', title: '乙书', author: '乙' },
      ],
      chapters: [{
        id: 'c1',
        title: '第一章',
        blocks: [{ id: 'p1', kind: 'p', text: options.readerText ?? '读本里的独有句子，另有共享标记。', terms: [], citations: [] }],
      }],
      concepts: [],
      citations: {},
    },
  }
}

function archive(): ResearchArchive {
  return {
    version: 1,
    claims: [
      { id: 'cl', bookId: 'a', core: true, citations: ['ca'], proposition: '甲命题' },
      { id: 'cr', bookId: 'b', core: true, citations: ['cb'], proposition: '乙命题' },
    ],
    entries: [
      {
        id: 'ov', kind: 'overview', title: '合读总览', bookIds: ['a', 'b'], related: ['bk', 'tp'],
        locations: [],
        sections: [{ title: '范围', lines: [{ text: '总览提到蒸馏专名，也写了分页词。', citations: [] }] }],
      },
      {
        id: 'bk', kind: 'book', title: '甲书深读', bookIds: ['a'], related: ['ov', 'tp', 'cs'],
        locations: [{ chapterId: 'c1', blockId: 'p1' }],
        sections: [{ title: '主线', lines: [{ text: '甲书正文里的共享标记。', citations: ['ca'] }] }],
        steps: [{ text: '甲书步骤专名。', citations: ['ca'], claimIds: ['cl'] }],
        frameworks: [{ name: '借助框架', text: '框架说明假于物。', citations: ['ca'], claimIds: ['cl'] }],
      },
      {
        id: 'cs', kind: 'concept', title: '善假于物', bookIds: ['a'], related: ['bk'],
        senseIds: ['use'], locations: [],
        sections: [{ title: '词义', lines: [{ text: '概念条目解释借助，并重复分页词。', citations: ['ca'] }] }],
      },
      {
        id: 'tp', kind: 'topic', title: '借助与师承', bookIds: ['a', 'b'], related: ['ov', 'bk'],
        findingIds: ['f1'], locations: [],
        sections: [{ title: '对照', lines: [{ text: '专题正文比较两书。', citations: ['ca', 'cb'] }] }],
      },
    ],
    findings: [{
      id: 'f1', left: 'cl', right: 'cr', leftRef: 'ca', rightRef: 'cb', type: '冲突',
      explanation: '两侧对借助的边界不同。', topicId: 'tp', adopted: true,
    }],
    citations: {
      ca: { id: 'ca', bookId: 'a', label: '甲出处', quote: '甲句', sourceId: 'sa', block: 0, offset: 0 },
      cb: { id: 'cb', bookId: 'b', label: '乙出处', quote: '乙句', sourceId: 'sb', block: 0, offset: 0 },
    },
    coverage: {
      core: 2, complete: 2, written: 2, checked: 2, candidates: 2, processed: 2, findings: 1, bilateral: 1, unresolved: 0,
    },
  }
}

async function withSearch(current: ReadingBundle) {
  const app = Fastify()
  registerSearch(app, () => current, () => [], { useWorker: false, ftsMode: 'disabled' })
  return {
    app,
    async post(payload: Record<string, unknown>) {
      const response = await app.inject({ method: 'POST', url: '/api/groups/g-research/search', payload })
      return { status: response.statusCode, body: response.json() as SearchResponse & { error?: string } }
    },
    async facets() {
      const response = await app.inject({ method: 'GET', url: '/api/groups/g-research/search/facets' })
      return response.json() as { facets: SearchResponse['facets'] }
    },
  }
}

test('旧书组不检索研究资料', async () => {
  const cases = [
    bundle({}),
    bundle({ hasResearch: false, archive: archive() }),
    bundle({ hasResearch: true }),
  ]
  for (const item of cases) {
    const search = await withSearch(item)
    const facets = await search.facets()
    assert.equal(facets.facets.hasResearch, false)
    assert.deepEqual(facets.facets.researchEntries, [])
    const found = await search.post({ query: '蒸馏专名', scope: 'all' })
    assert.equal(found.status, 200)
    assert.equal(found.body.counts.research.blocks, 0)
    assert.equal(found.body.items.some(hit => hit.category === 'research'), false)
    const reader = await search.post({ query: '独有句子', scope: 'all' })
    assert.equal(reader.body.counts.reader.blocks, 1)
    const classic = reader.body.counts.concept.matches
      + reader.body.counts.reader.matches
      + reader.body.counts.note.matches
      + reader.body.counts.source.matches
    assert.equal(reader.body.counts.research.matches, 0)
    assert.equal(reader.body.totalMatches, classic)
    await search.app.close()
  }
})

test('研究资料进入书组检索，并可按书、类型和关联筛选', async () => {
  const current = bundle({ hasResearch: true, archive: archive() })
  const search = await withSearch(current)
  const facets = await search.facets()
  assert.equal(facets.facets.hasResearch, true)
  assert.deepEqual(facets.facets.researchEntries.map(entry => entry.id), ['ov', 'bk', 'cs', 'tp'])

  const overview = await search.post({ query: '蒸馏专名', scope: 'all' })
  assert.equal(overview.body.counts.research.blocks, 1)
  assert.equal(overview.body.items[0].category, 'research')
  assert.equal(overview.body.items[0].entryId, 'ov')
  assert.deepEqual(overview.body.items[0].target, { kind: 'research', entryId: 'ov', researchKind: 'overview' } satisfies ReadingTarget)
  assert.equal(overview.body.items[0].matches.every(match => match.target.kind === 'research'), true)

  const shared = await search.post({ query: '共享标记', scope: 'all' })
  assert.equal(shared.body.counts.reader.blocks, 1)
  assert.equal(shared.body.counts.research.blocks, 1)
  const narrowed = await search.post({ query: '共享标记', scope: 'all', filters: { researchKind: 'book' } })
  assert.equal(narrowed.body.counts.reader.blocks, 0)
  assert.equal(narrowed.body.counts.research.blocks, 1)
  assert.equal(narrowed.body.items[0].entryId, 'bk')

  const byBook = await search.post({ query: '共享标记', scope: 'research', filters: { bookId: 'b' } })
  assert.equal(byBook.body.totalBlocks, 0)
  const topic = await search.post({ query: '冲突', scope: 'research', filters: { bookId: 'b', researchKind: 'topic' } })
  assert.equal(topic.body.items.length, 1)
  assert.equal(topic.body.items[0].entryId, 'tp')
  assert.equal(topic.body.items[0].target.kind, 'research')

  const related = await search.post({ query: '步骤专名', scope: 'all', filters: { relation: 'cs' } })
  assert.deepEqual(related.body.items.map(hit => hit.entryId), ['bk'])
  assert.equal(related.body.items[0].matchCount, 1)
  assert.equal(related.body.counts.reader.blocks, 0)
  assert.equal(related.body.counts.research.matches, 1)

  const readerOnly = await search.post({ query: '独有句子', scope: 'research' })
  assert.equal(readerOnly.body.totalBlocks, 0)

  const page = await search.post({ query: '分页词', scope: 'research', limit: 1 })
  assert.equal(page.body.items.length, 1)
  assert.equal(page.body.hasMore, true)
  const next = await search.post({ query: '分页词', scope: 'research', limit: 1, cursor: page.body.nextCursor })
  assert.equal(next.status, 200)
  assert.equal(next.body.items.length, 1)
  assert.notEqual(next.body.items[0].entryId, page.body.items[0].entryId)

  assert.equal((await search.post({ query: '蒸馏专名', filters: { researchKind: 'nope' } })).status, 400)

  const duplicated = archive()
  const comparison = duplicated.entries.find(entry => entry.id === 'tp')!
  const line = { text: '冲突 · 两侧对借助的边界不同。', citations: ['ca', 'cb'], findingId: 'f1' }
  comparison.sections.push({ title: '综合判断', lines: [line] }, { title: '分歧与边界', lines: [line] })
  const book = duplicated.entries.find(entry => entry.id === 'bk')
  if (!book) throw new Error('missing book')
  book.sections[0].lines.push(
    { text: '甲书步骤专名。', citations: ['ca'] },
    { text: '框架说明假于物。', citations: ['ca'] },
  )
  const extra = await withSearch(bundle({ hasResearch: true, archive: duplicated }))
  const finding = await extra.post({ query: '两侧对借助的边界不同', scope: 'research' })
  assert.equal(finding.body.counts.research.matches, 1)
  const step = await extra.post({ query: '步骤专名', scope: 'research' })
  const frame = await extra.post({ query: '借助框架', scope: 'research' })
  assert.equal(step.body.counts.research.blocks, 1)
  assert.equal(step.body.counts.research.matches, 1)
  assert.equal(step.body.items[0].matchCount, 1)
  assert.equal(frame.body.totalBlocks, 0)
  await extra.app.close()
  await search.app.close()
})

test('研究资料正文变化会改变检索修订号', () => {
  const first = bundle({ hasResearch: true, archive: archive() })
  const second = bundle({ hasResearch: true, archive: archive() })
  second.researchArchive!.entries[0].sections[0].lines[0].text = '总览改写后的句子。'
  assert.notEqual(computeDynamicRevision(first, []), computeDynamicRevision(second, []))
  const legacy = bundle({})
  assert.notEqual(computeDynamicRevision(legacy, []), computeDynamicRevision(first, []))
})
