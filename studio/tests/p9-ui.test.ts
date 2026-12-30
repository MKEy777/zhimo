import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ResearchDetail, ResearchIndex } from '../shared/archive.js'
import type { ReadingTarget } from '../shared/location.js'
import type { ReaderGroup } from '../shared/types.js'
import {
  buildArchiveGraph,
  downloadFileName,
  pickConceptEntry,
  resolveConceptEntry,
  safeDownloadTitle,
} from '../web/research-archive-model.js'
import { ResearchArchiveView } from '../web/research-archive-view.js'

const coverage = {
  core: 2, complete: 1, written: 1, checked: 1, candidates: 3, processed: 2, findings: 2, bilateral: 2, unresolved: 1,
}

function group(): ReaderGroup {
  return {
    id: 'g', title: '合读', description: '', sample: false, format: 'reader', hasResearch: true,
    books: [
      { id: 'a', title: '甲书', author: '甲' },
      { id: 'b', title: '乙书', author: '乙' },
    ],
    chapters: [{
      id: 'c1', title: '开篇',
      blocks: [{ id: 'p1', kind: 'p', text: '假舟楫者可以绝江河。', terms: [], citations: ['ca'] }],
    }],
    concepts: [{
      id: 'use', title: '善假于物', aliases: [], bookId: 'a', definition: '借助外物。', citations: ['ca'], links: [],
    }],
    citations: {
      ca: { id: 'ca', bookId: 'a', label: '甲出处', quote: '假舟楫者', sourceId: 'sa', block: 0, offset: 0 },
      cb: { id: 'cb', bookId: 'b', label: '乙出处', quote: '必有师', sourceId: 'sb', block: 0, offset: 0 },
    },
  }
}

function index(): ResearchIndex {
  return {
    version: 1,
    coverage,
    entries: [
      { id: 'ov', kind: 'overview', title: '合读总览', bookIds: ['a', 'b'], related: ['tp'] },
      { id: 'bk', kind: 'book', title: '甲书深读', bookIds: ['a'], related: ['ov'] },
      { id: 'same', kind: 'concept', title: '善假于物', bookIds: ['a'], related: [] },
      { id: 'sense', kind: 'concept', title: '借物别名', bookIds: ['a'], related: [] },
      { id: 'tp', kind: 'topic', title: '借助与师承', bookIds: ['a', 'b'], related: ['ov', 'bk'] },
    ],
    findings: [
      {
        id: 'kept', left: 'l', right: 'r', leftRef: 'ca', rightRef: 'cb', type: '冲突',
        explanation: '两侧对借助的边界不同。', topicId: 'tp', adopted: true,
      },
      {
        id: 'open', left: 'l', right: 'r', leftRef: 'ca', rightRef: 'cb', type: '未决',
        explanation: '师承是否同一前提尚未判定。', topicId: 'tp', adopted: false,
      },
    ],
  }
}

test('概念研究优先用词义编号，没有该字段时才按标题', async () => {
  assert.deepEqual(pickConceptEntry([
    { id: 'titled', title: '善假于物' },
    { id: 'sensed', title: '借物别名', senseIds: ['use'] },
  ], 0, { id: 'use', title: '善假于物' }), { id: 'sensed', done: true })
  assert.deepEqual(pickConceptEntry([
    { id: 'only', title: '善假于物' },
  ], 0, { id: 'use', title: '善假于物' }), { id: 'only', done: true })
  assert.deepEqual(pickConceptEntry([
    { id: 'other', title: '善假于物', senseIds: ['else'] },
  ], 0, { id: 'use', title: '善假于物' }), { done: true })
  assert.equal(pickConceptEntry([
    { id: 'a', title: '善假于物' },
  ], 1, { id: 'use', title: '善假于物' }).done, false)

  const loaded: string[] = []
  const resolved = await resolveConceptEntry(index().entries, { id: 'use', title: '善假于物' }, async id => {
    loaded.push(id)
    if (id === 'sense') return { senseIds: ['use'] }
    if (id === 'same') return { senseIds: ['else'] }
    return null
  })
  assert.equal(resolved, 'sense')
  assert.deepEqual(loaded, ['same', 'sense'])

  const titled = await resolveConceptEntry(
    [{ id: 'plain', kind: 'concept', title: '善假于物' }],
    { id: 'use', title: '善假于物' },
    async () => ({}),
  )
  assert.equal(titled, 'plain')
  const ambiguous = await resolveConceptEntry([
    { id: 'one', kind: 'concept', title: '善假于物' },
    { id: 'two', kind: 'concept', title: '善假于物' },
  ], { id: 'use', title: '善假于物' }, async () => ({}))
  assert.equal(ambiguous, undefined)

  const calls: string[] = []
  const direct = await resolveConceptEntry([
    { id: 'same', kind: 'concept', title: '善假于物' },
    { id: 'sense', kind: 'concept', title: '借物别名', senseIds: ['use'] },
  ], { id: 'use', title: '善假于物' }, async id => {
    calls.push(id)
    return null
  })
  assert.equal(direct, 'sense')
  assert.deepEqual(calls, [])

  const missed: string[] = []
  const titledFromIndex = await resolveConceptEntry([
    { id: 'miss', kind: 'concept', title: '善假于物', senseIds: ['else'] },
    { id: 'plain', kind: 'concept', title: '善假于物' },
  ], { id: 'use', title: '善假于物' }, async id => {
    missed.push(id)
    return {}
  })
  assert.equal(titledFromIndex, 'plain')
  assert.deepEqual(missed, ['plain'])
})

test('关系图保留采纳状态和两侧出处', () => {
  const graph = buildArchiveGraph(index(), group().books, group().citations)
  assert.equal(graph.overviewTitle, '合读总览')
  assert.equal(graph.books.find(book => book.id === 'a')?.entryId, 'bk')
  const kept = graph.findings.find(item => item.id === 'kept')
  const open = graph.findings.find(item => item.id === 'open')
  assert.equal(kept?.adopted, true)
  assert.equal(open?.adopted, false)
  assert.equal(kept?.leftQuote, '假舟楫者')
  assert.equal(kept?.rightQuote, '必有师')
  assert.equal(kept?.leftBookTitle, '甲书')
  assert.equal(kept?.rightBookTitle, '乙书')
  assert.equal(kept?.topicTitle, '借助与师承')
})

test('下载文件名读取服务端给出的中文名', () => {
  assert.equal(downloadFileName("attachment; filename=\"research.md\"; filename*=UTF-8''%E7%94%B2%E4%B9%A6.md", '研究资料.md'), '甲书.md')
  assert.equal(downloadFileName(null, '研究资料.zip'), '研究资料.zip')
  assert.equal(safeDownloadTitle('甲/书', 'md'), '甲 书.md')
})

test('研究资料视图可切换类别、打开原文并显示采纳状态', () => {
  const visits: ReadingTarget[] = []
  const sources: string[] = []
  const html = renderToStaticMarkup(createElement(ResearchArchiveView, {
    group: group(),
    index: index(),
    kind: 'topic',
    onKind() {},
    selectedId: 'tp',
    onSelect() {},
    detail: {
      entry: {
        id: 'tp', kind: 'topic', title: '借助与师承', bookIds: ['a', 'b'], related: ['bk'],
        locations: [{ chapterId: 'c1', blockId: 'p1' }],
        sections: [{ title: '对照', lines: [
          { text: '专题比较两书。', citations: ['ca', 'cb'] },
          { text: '冲突 · 两侧对借助的边界不同。', citations: ['ca', 'cb'], findingId: 'kept' },
        ] }],
      },
      citations: group().citations,
    },
    detailLoading: false,
    detailError: '',
    onRetryDetail() {},
    onVisit(target) { visits.push(target) },
    onSource(id) { sources.push(id) },
    onDownloadAll() {},
    onDownloadOne() {},
    downloading: '',
    findingId: 'kept',
    onFinding() {},
    notice: '',
  }))
  assert.match(html, /总览/)
  assert.match(html, /单书笔记/)
  assert.match(html, /概念/)
  assert.match(html, /专题/)
  assert.match(html, /下载全部/)
  assert.match(html, /下载本条/)
  assert.match(html, /已采纳/)
  assert.match(html, /未采纳/)
  assert.equal(html.split('两侧对借助的边界不同。').length - 1, 1)
  assert.match(html, /专题比较两书。/)
  assert.match(html, /假舟楫者/)
  assert.match(html, /必有师/)
  assert.match(html, /开篇/)
  assert.match(html, /单书笔记 · 甲书深读/)
  assert.equal(visits.length, 0)
  assert.equal(sources.length, 0)
  assert.match(html, /开篇 · 假舟楫者可以绝江河/)

  const overview = renderToStaticMarkup(createElement(ResearchArchiveView, {
    group: group(),
    index: index(),
    kind: 'overview',
    onKind() {},
    selectedId: 'ov',
    onSelect() {},
    detail: null,
    detailLoading: false,
    detailError: '',
    onRetryDetail() {},
    onVisit() {},
    onSource() {},
    onDownloadAll() {},
    onDownloadOne() {},
    downloading: '',
    findingId: 'kept',
    onFinding() {},
    notice: '',
  }))
  assert.match(overview, /aria-label="单书笔记与专题关系"/)
  assert.match(overview, /已采纳/)
  assert.match(overview, /未采纳/)
  assert.match(overview, /假舟楫者/)
  assert.match(overview, /必有师/)
  assert.match(overview, /《甲书》/)
  assert.match(overview, /《乙书》/)
  assert.match(overview, /借助与师承/)
})

test('已经写进小节的论证和框架不再重复显示', () => {
  const entry = {
    id: 'bk', kind: 'book', title: '甲书深读', bookIds: ['a'], related: [],
    locations: [],
    sections: [{ title: '主张', lines: [{ text: '已经写进正文。', citations: [] }] }],
    steps: [
      { text: '已经写进正文。', citations: [] },
      { text: '只在步骤里。', citations: [] },
    ],
    frameworks: [
      { name: '重复框架', text: '已经写进正文。', citations: [] },
      { name: '新框架', text: '框架独有说明。', citations: [] },
    ],
  } as ResearchDetail['entry']
  const html = renderToStaticMarkup(createElement(ResearchArchiveView, {
    group: group(),
    index: index(),
    kind: 'book',
    onKind() {},
    selectedId: 'bk',
    onSelect() {},
    detail: { entry, citations: {} },
    detailLoading: false,
    detailError: '',
    onRetryDetail() {},
    onVisit() {},
    onSource() {},
    onDownloadAll() {},
    onDownloadOne() {},
    downloading: '',
    findingId: '',
    onFinding() {},
    notice: '',
  }))
  assert.equal(html.split('已经写进正文。').length - 1, 1)
  assert.match(html, /只在步骤里/)
  assert.match(html, /新框架/)
  assert.match(html, /框架独有说明/)
  assert.equal(html.includes('重复框架'), false)
})
