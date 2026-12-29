import assert from 'node:assert/strict'
import { test } from 'node:test'
import Fastify from 'fastify'
import { buildReportGraph, registerReportGraph } from '../server/report-graph.js'
import type { ReadingBundle } from '../shared/types.js'
import type { ReportGraph } from '../shared/workbench.js'

function legacyReportBundle(): ReadingBundle {
  const quoteA = '先画水线，再等渗水停止，才能比较两次的深度。'
  const quoteB = '如果容器的口径不同，就不能用水位来比较体积。'
  const quoteAppendixOnly = '这段话仅出现在出处附录，正文未引用。'
  return {
    sources: [
      {
        id: 'src-a', bookId: 'b1', title: '坡上的水',
        blocks: [
          { text: '🧪 记录：' + quoteA, page: 8 },
          { text: quoteAppendixOnly, page: 9 },
        ],
      },
      {
        id: 'src-b', bookId: 'b2', title: '壶里的水',
        blocks: [{ text: '说明：' + quoteB, page: 3 }],
      },
    ],
    group: {
      id: 'legacy-report',
      format: 'report',
      light: true,
      title: '放学后，怎样比较两盆水？',
      description: '比较两次测量的条件',
      sample: false,
      books: [
        { id: 'b1', title: '坡上的水', author: '甲' },
        { id: 'b2', title: '壶里的水', author: '乙' },
      ],
      concepts: [],
      citations: {
        'b1-e1': { id: 'b1-e1', bookId: 'b1', sourceId: 'src-a', block: 0, offset: '🧪 记录：'.length, label: '坡上的水 · 第 8 页', quote: quoteA },
        'b1-e1-dup': { id: 'b1-e1-dup', bookId: 'b1', sourceId: 'src-a', block: 0, offset: '🧪 记录：'.length, label: '坡上的水 · 第 8 页', quote: quoteA },
        'b2-e1': { id: 'b2-e1', bookId: 'b2', sourceId: 'src-b', block: 0, offset: '说明：'.length, label: '壶里的水 · 第 3 页', quote: quoteB },
        'appendix-only': { id: 'appendix-only', bookId: 'b1', sourceId: 'src-a', block: 1, offset: 0, label: '坡上的水 · 第 9 页', quote: quoteAppendixOnly },
      },
      chapters: [
        {
          id: 's1', title: '画一道水线',
          blocks: [
            { id: 's1-p1', kind: 'p', text: '放学后小林拿出两盆水，想决定哪盆更多。', terms: [], citations: [] },
            { id: 's1-p2', kind: 'quote', text: `甲 《坡上的水》原话：“${quoteA}”`, terms: [], citations: ['b1-e1'] },
            { id: 's1-p3', kind: 'p', text: '等渗水停止以后再记录水线，两次深度才能直接比较。', terms: [], citations: ['b1-e1'] },
          ],
        },
        {
          id: 's2', title: '换一只容器',
          blocks: [
            { id: 's2-p1', kind: 'p', text: '此处待核实（待查原著：壶里的水 · 第 3 页）', terms: [], citations: [] },
            { id: 's2-p2', kind: 'p', text: '如果两只盆的口径不同，单看水位会产生误判。', terms: [], citations: ['b2-e1', 'b1-e1-dup'] },
          ],
        },
        {
          id: 's3', title: '旧数据无引用小节',
          blocks: [
            { id: 's3-p1', kind: 'p', text: '旧报告本节只保留了正文摘录，尚未绑定引文编号。', terms: [], citations: [] },
          ],
        },
        {
          id: 'sources', title: '出处',
          blocks: [
            { id: 'sources-1', kind: 'p', text: `坡上的水 · 第 8 页：“${quoteA}”`, terms: [], citations: ['b1-e1'] },
            { id: 'sources-2', kind: 'p', text: `坡上的水 · 第 9 页：“${quoteAppendixOnly}”`, terms: [], citations: ['appendix-only'] },
          ],
        },
      ],
      incomplete: true,
      gaps: ['第 2 节已撤下无法核实的内容。'],
    },
  }
}

function topicReportBundle(): ReadingBundle {
  const quote = '社会必要劳动时间决定商品价值量。'
  return {
    sources: [
      { id: 's1', bookId: 'bk1', title: '原著甲', blocks: [{ text: '原文：' + quote, page: 12 }] },
    ],
    group: {
      id: 'new-report',
      format: 'report',
      light: true,
      title: '价值形成与检验',
      description: '带研究要点的新报告',
      sample: false,
      books: [{ id: 'bk1', title: '原著甲', author: '作者甲' }],
      concepts: [],
      citations: {
        c1: { id: 'c1', bookId: 'bk1', sourceId: 's1', block: 0, offset: 3, label: '原著甲 · 第 12 页', quote },
      },
      topics: [
        { question: '价值量由什么尺度决定？', section: '尺度与依据', chapterId: 'ch1', headingId: 'h1', argumentIds: ['arg1'], hasGaps: false },
        { question: '国际贸易的例外如何处理？', section: '未核实问题', chapterId: 'ch1', headingId: 'h2', argumentIds: [], hasGaps: true },
      ],
      chapters: [
        {
          id: 'ch1', title: '尺度与依据',
          blocks: [
            { id: 'h1', kind: 'h3', text: '尺度与依据', terms: [], citations: [] },
            { id: 'arg1', kind: 'p', text: '价值量取决于平均社会必要劳动时间，而非个别耗时。', terms: [], citations: ['c1'] },
            { id: 'h2', kind: 'h3', text: '未核实问题', terms: [], citations: [] },
          ],
        },
        {
          id: 'sources', title: '出处',
          blocks: [
            { id: 'src-1', kind: 'p', text: `原著甲 · 第 12 页：“${quote}”`, terms: [], citations: ['c1'] },
          ],
        },
      ],
    },
  }
}

test('旧轻量报告主干图：排除出处附录、去重引文节点、缺论点用正文摘录并标缺口', () => {
  const bundle = legacyReportBundle()
  const graph = buildReportGraph(bundle)

  assert.equal(graph.title, bundle.group.title)
  const ids = new Set(graph.nodes.map(node => node.id))
  assert.equal(ids.size, graph.nodes.length)
  for (const edge of graph.edges) {
    assert.ok(ids.has(edge.from), `missing edge.from ${edge.from}`)
    assert.ok(ids.has(edge.to), `missing edge.to ${edge.to}`)
  }

  // Appendix chapter & appendix-only citation must be excluded
  assert.ok(!graph.nodes.some(node => node.id === 'chapter:sources' || node.id.includes(':sources:')))
  assert.ok(!graph.nodes.some(node => node.target && 'chapterId' in node.target && node.target.chapterId === 'sources'))
  assert.ok(!graph.nodes.some(node => node.citationId === 'appendix-only'))

  // Deduplicated citation: b1-e1 and b1-e1-dup point to identical source span -> single node!
  const b1Nodes = graph.nodes.filter(node => node.citationId === 'b1-e1' || node.citationId === 'b1-e1-dup')
  assert.equal(b1Nodes.length, 1)
  assert.equal(b1Nodes[0].target?.kind, 'source')
  assert.equal(b1Nodes[0].target?.from, '🧪 记录：'.length)

  // s3 has no cited claims -> falls back to prose excerpt AND marks gap
  assert.ok(graph.nodes.some(node => node.id === 'claim:s3:s3-p1' && node.label.startsWith('正文摘录：')))
  assert.ok(graph.nodes.some(node => node.id === 'gap:s3:uncited' && node.label.startsWith('缺口：')))

  // Explicit redacted block gap & group-level gap are marked
  assert.ok(graph.nodes.some(node => node.id === 'gap:s2:s2-p1' && node.label.includes('此处待核实')))
  assert.ok(graph.nodes.some(node => node.label.includes('第 2 节已撤下无法核实的内容')))
})

test('新报告主干图：优先使用 TopicLocation 有据论点，并反映最新改写正文', async () => {
  const bundle = topicReportBundle()
  const app = Fastify()
  registerReportGraph(app, id => (id === bundle.group.id ? bundle : undefined))

  const first = await app.inject({ method: 'GET', url: '/api/groups/new-report/report-graph' })
  assert.equal(first.statusCode, 200)
  const graph1 = first.json<ReportGraph>()
  assert.ok(graph1.nodes.some(n => n.id === 'claim:ch1:arg1' && n.label.includes('平均社会必要劳动时间')))
  assert.ok(graph1.nodes.some(n => n.citationId === 'c1'))
  assert.ok(graph1.nodes.some(n => n.label.includes('缺口：') && n.label.includes('国际贸易的例外')))
  assert.ok(!graph1.nodes.some(n => n.id === 'chapter:sources'))

  // Simulate local rewrite updating current prose in bundle -> GET /report-graph reflects new prose immediately
  bundle.group.chapters[0].blocks[1].text = '修订后结论：决定价值量的是社会必要劳动时间。'
  const second = await app.inject({ method: 'GET', url: '/api/groups/new-report/report-graph' })
  assert.equal(second.statusCode, 200)
  const graph2 = second.json<ReportGraph>()
  assert.ok(graph2.nodes.some(n => n.id === 'claim:ch1:arg1' && n.label.includes('修订后结论')))

  // Unknown group returns 404
  const missing = await app.inject({ method: 'GET', url: '/api/groups/does-not-exist/report-graph' })
  assert.equal(missing.statusCode, 404)

  await app.close()
})

test('报告主干图边界：UTF-16 代理对安全截断、多种附录标题排除与缺口兜底', () => {
  const quote = '𠮷'.repeat(30) + '古籍原文引证。'
  const bundle: ReadingBundle = {
    sources: [{ id: 's1', bookId: 'b1', title: '古籍', blocks: [{ text: quote }] }],
    group: {
      id: 'edge-report',
      format: 'report',
      light: true,
      incomplete: true,
      title: '古籍长标题' + '𠮷'.repeat(30),
      description: '',
      sample: false,
      books: [{ id: 'b1', title: '古籍', author: '佚名' }],
      concepts: [],
      citations: { c1: { id: 'c1', bookId: 'b1', sourceId: 's1', block: 0, offset: 0, label: '古籍 · 卷一', quote } },
      chapters: [
        {
          id: 's1', title: '正文第一部分',
          blocks: [
            { id: 'p1', kind: 'p', text: '𠮷'.repeat(40) + '这是一个非常长的论点陈述。', terms: [], citations: ['c1'] },
          ],
        },
        {
          id: 'bib', title: '参考文献与引文附录',
          blocks: [{ id: 'bib-1', kind: 'p', text: '不应出现在主干图中的附录段落。', terms: [], citations: ['c1'] }],
        },
        { id: 'survey', title: '附录A　量表', blocks: [] },
      ],
    },
  }
  const graph = buildReportGraph(bundle)
  // No broken lone UTF-16 surrogates in any label
  for (const node of graph.nodes) {
    assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(node.label), `broken surrogate in ${node.label}`)
  }
  assert.ok(!graph.nodes.some(node => node.id === 'chapter:bib'))
  assert.ok(!graph.nodes.some(node => node.id === 'chapter:survey'))
  assert.ok(graph.nodes.some(node => node.id === 'gap:incomplete' && node.label.startsWith('缺口：')))
})

test('主干图以当前原著核实出处并区分重复要点与缺口', () => {
  const bundle = topicReportBundle()
  const topic = bundle.group.topics![0]
  bundle.group.topics = [topic, { ...topic, question: '同一论点能否支撑另一问题？' }]
  const cite = bundle.group.citations.c1
  const originalGraph = buildReportGraph(bundle)
  assert.equal(originalGraph.nodes.filter(node => node.id === 'claim:ch1:arg1').length, 1)
  assert.equal(originalGraph.nodes.filter(node => node.id.startsWith('gap:')).length, 0)

  cite.offset = 0
  const staleGraph = buildReportGraph(bundle)
  assert.ok(!staleGraph.nodes.some(node => node.citationId === cite.id))
  assert.ok(staleGraph.edges.some(edge => edge.to === 'claim:ch1:arg1' && edge.label === '正文摘录'))
  assert.equal(staleGraph.nodes.filter(node => node.id.startsWith('gap:ch1:topic-')).length, 2)
})
