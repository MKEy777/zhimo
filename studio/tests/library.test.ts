import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import Fastify from 'fastify'
import { loadLegacy, validateReferences } from '../server/library/index.js'
import { registerReader } from '../server/reader.js'
import type { ReadingBundle, SourcePage } from '../shared/types.js'

const runtime = fileURLToPath(new URL('../.runtime/library/', import.meta.url))
const dataDir = process.env.ZHIMO_WEB_LIBRARY || fileURLToPath(new URL('../.local/', import.meta.url))
const [legacy] = await loadLegacy(dataDir)

test('读本的关系出处须覆盖两书，单侧、未知或越界的原文位置均不能发布', () => {
  const ids = ['a', 'b', 'c']
  const data: ReadingBundle = {
    group: {
      id: 'reader', title: '对读', description: '', sample: false, format: 'reader',
      books: ids.map(id => ({ id, title: id, author: id })),
      chapters: [{ id: 'ch01', title: '本章', blocks: [
        { id: 'p', kind: 'p', text: '辨别词义', terms: [], citations: ['a', 'b'] },
      ] }],
      concepts: ids.map(id => ({ id, title: '同名词', bookId: id, aliases: [], definition: id,
        citations: [id], links: [] })),
      citations: Object.fromEntries(ids.map(id => [id, { id, bookId: id, sourceId: id,
        label: id, block: 0, offset: 0, quote: id }])),
    },
    sources: ids.map(id => ({ id, bookId: id, title: id, blocks: [{ text: id }] })),
  }
  const edge = { to: 'b', type: '未决', citations: ['a', 'b'] }
  data.group.concepts[0].links.push(edge)
  validateReferences(data)
  for (const wrong of [['a'], ['a', 'missing'], ['a', 'b', 'c'], []]) {
    edge.citations = wrong
    assert.throws(() => validateReferences(data), /两侧出处/)
  }
  edge.citations = ['a', 'b']
  for (const offset of [-1, 0.1, NaN]) {
    data.group.citations.a.offset = offset
    assert.throws(() => validateReferences(data), /引文无法定位/)
  }
  data.group.citations.a.offset = 0
  data.group.citations.a.quote = ''
  assert.throws(() => validateReferences(data), /引文无法定位/)
})

test('legacy loader ignores absent libraries and rejects corrupted UTF-16 anchors', async t => {
  await mkdir(runtime, { recursive: true })
  const tmp = await mkdtemp(join(runtime, 'loader-'))
  t.after(() => rm(tmp, { recursive: true, force: true }))
  assert.deepEqual(await loadLegacy(tmp), [])

  const filename = join(tmp, 'legacy.json')
  await writeFile(filename, '{}')
  await assert.rejects(loadLegacy(tmp), /数据格式无效/)
  const fixture: ReadingBundle = {
    group: {
      id: 'fixture', title: '测试', description: '', sample: false,
      books: [{ id: 'book', title: '原书', author: '作者' }],
      chapters: [{ id: 'chapter', title: '读本', blocks: [
        { id: 'paragraph', kind: 'p', text: '示例段落', terms: [], citations: ['cite'] },
      ] }],
      concepts: [],
      citations: { cite: { id: 'cite', sourceId: 'source', bookId: 'book',
        block: 0, label: '第一章', quote: '原文', offset: 2 } },
    },
    sources: [{ id: 'source', title: '原书', bookId: 'book', blocks: [{ text: '𠮷原文' }] }],
  }
  await writeFile(filename, JSON.stringify([fixture]))
  assert.deepEqual(await loadLegacy(tmp), [fixture])
  fixture.group.citations.cite.offset = 1
  await writeFile(filename, JSON.stringify([fixture]))
  await assert.rejects(loadLegacy(tmp), /引文无法定位 cite/)
})

test('ten-book export preserves chapters, first mentions, senses and exact original anchors',
  { skip: legacy ? false : 'local legacy.json is not distributed' }, () => {
    const { group, sources } = legacy
    assert.equal(group.id, 'economics')
    assert.equal(group.books.length, 10)
    assert.equal(group.concepts.length, 180)
    assert.equal(group.chapters.length, 14)
    assert.equal(sources.length, 12)
    assert.deepEqual(sources.filter(s => s.bookId === 'b02').map(s => s.id), ['b02-1', 'b02-2', 'b02-3'])
    assert.equal(group.concepts.flatMap(c => c.links).length, 290)
    assert.ok(group.chapters[0].blocks.some(b => b.kind === 'list' && b.markdown?.startsWith('1.')))
    assert.ok(group.chapters[0].blocks.some(b => b.kind === 'table' && b.markdown?.startsWith('|')))
    assert.ok(group.chapters.every(ch => ch.blocks.some(b => b.kind === 'h2') && ch.blocks.some(b => b.citations.length)))

    const originals = new Map(sources.map(source => [source.id, source]))
    assert.equal(Object.keys(group.citations).length, 1052)
    const bySource = new Map<string, number>()
    for (const [id, anchor] of Object.entries(group.citations)) {
      assert.equal(anchor.id, id)
      const source = originals.get(anchor.sourceId)
      assert.ok(source)
      assert.equal(source.bookId, anchor.bookId)
      const paragraph = source.blocks[anchor.block]
      assert.equal(paragraph.text.slice(anchor.offset, anchor.offset + anchor.quote.length), anchor.quote)
      assert.ok(paragraph.label && anchor.label.endsWith(paragraph.label))
      bySource.set(source.id, (bySource.get(source.id) ?? 0) + 1)
    }
    assert.deepEqual(Object.fromEntries(bySource), {
      b01: 75, 'b02-1': 155, 'b02-2': 70, 'b02-3': 95,
      b03: 151, b04: 90, b05: 109, b06: 59, b07: 52, b08: 52, b09: 72, b10: 72,
    })
    assert.equal(Object.keys(group.citations).filter(key => /^b\d+:c\d+:\d+(?::\d+)?$/.test(key)).length, 598)
    assert.equal(group.citations['b08:c13:1'].quote, group.citations['b08:c13:1:1'].quote)
    assert.notEqual(group.citations['b08:c13:1'].block, group.citations['b08:c13:1:1'].block)
    assert.ok(group.concepts.every(c => c.citations.length))
    const terms = new Map(group.concepts.map(term => [term.id, term]))
    const crossBook = group.concepts.flatMap(term => term.links.filter(link => terms.get(link.to)?.bookId !== term.bookId))
    assert.equal(crossBook.length, 4)

    const term = terms.get('t02-social-time')
    assert.equal(term?.title, '社会必要劳动时间')
    assert.equal(term.citations[0], 'b02:c5:0')
    const definition = group.citations[term.citations[0]]
    assert.equal(definition.sourceId, 'b02-1')
    assert.equal(definition.block, 393)
    assert.ok(definition.quote.startsWith(term.title + '是'))
    assert.ok(group.chapters[0].blocks.some(block => block.citations.includes(definition.id)))
    assert.ok(group.chapters[2].blocks.some(block => block.citations.includes(definition.id) &&
      block.terms.some(mark => mark.ids.length === 1 && mark.ids[0] === term.id)))

    assert.ok(group.chapters[2].blocks.some(block => block.terms.some(mark =>
      block.text.slice(mark.from, mark.to) === '价值' &&
      mark.ids.includes('t02-value') && mark.ids.includes('t03-value'))))
    for (const chapter of group.chapters) {
      const seen = new Set<string>()
      for (const block of chapter.blocks) {
        if (block.kind === 'h2' || block.kind === 'h3') seen.clear()
        if (block.kind === 'p') assert.doesNotMatch(block.text, /\*\*|\[[^\]]+\]\([^)]+\)/)
        for (const mark of block.terms) {
          const key = mark.ids.toSorted().join(',')
          assert.ok(!seen.has(key), 'Every section marks each candidate set once')
          const matched = block.text.slice(mark.from, mark.to)
          assert.ok(!/^[家论]|^主义/u.test(block.text.slice(mark.to)) || matched !== '资本')
          seen.add(key)
        }
      }
    }
    const serialized = JSON.stringify(legacy)
    assert.doesNotMatch(serialized, /(?:[A-Za-z]:[\\/]+Users[\\/]|file:\/\/|\/home\/[^/]+\/)/i)
    assert.ok(!serialized.includes('01_vol1_08_007_clean.html'))
  })

test('original API returns the requested Capital volume, quotation and surrounding blocks',
  { skip: legacy ? false : 'local legacy.json is not distributed' }, async t => {
    const db = new DatabaseSync(':memory:')
    const app = Fastify()
    t.after(async () => {
      await app.close()
      db.close()
    })
    registerReader(app, db, [legacy])
    for (const sourceId of ['b02-1', 'b02-2', 'b02-3']) {
      const citation = Object.values(legacy.group.citations).find(c => c.sourceId === sourceId && c.block > 16)
      assert.ok(citation)
      const response = await app.inject({
        url: `/api/groups/economics/sources/${sourceId}?at=${citation.block}`,
      })
      assert.equal(response.statusCode, 200)
      const page = response.json<SourcePage>()
      assert.equal(page.id, sourceId)
      assert.equal(page.bookId, 'b02')
      const relative = citation.block - page.start
      assert.ok(relative > 0 && relative + 1 < page.blocks.length)
      assert.ok(page.blocks[relative].text.startsWith(citation.quote, citation.offset))
    }
  })
