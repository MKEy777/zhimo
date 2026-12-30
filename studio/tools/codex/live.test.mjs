import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sampleBundle } from '../../server/sample.ts'
import { verifyReading } from './live.mjs'

// App Server v2 thread items use camelCase:
// mcpToolCall {id, server, tool, status, arguments, result?, error?}
// agentMessage {id, text, phase?}. Tool text is the public sample MCP receipt.
const helpId = 'help'
const askId = 'ask'
const helpQuote = '君子生非异也，善假于物也。'
const askQuote = '师者，所以传道受业解惑也。'

let itemSeq = 0
function nextId(prefix) {
  itemSeq += 1
  return prefix + '_' + itemSeq
}

// find_source windows a short quote unchanged and copies the block around its offset.
function snippet(text, index = 0, size = 650) {
  const start = Math.max(0, index - Math.floor(size / 4))
  const end = Math.min(start + size, text.length)
  return (start > 0 ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '')
}

function sourceHit(bundle, id) {
  const citation = bundle.group.citations[id]
  const source = bundle.sources.find(doc => doc.id === citation.sourceId)
  const quote = snippet(citation.quote)
  const context = snippet(source.blocks[citation.block].text, citation.offset, 900)
  return {
    citationId: citation.id, label: citation.label, quote, bookId: citation.bookId,
    sourceId: citation.sourceId, block: citation.block, offset: citation.offset, context,
  }
}

function groupMap(bundle, concepts = bundle.group.concepts) {
  return {
    title: bundle.group.title,
    books: bundle.group.books.map(book => ({ id: book.id, title: book.title, author: book.author })),
    concepts: concepts.map(concept => ({
      id: concept.id, title: concept.title, bookId: concept.bookId,
      references: concept.citations.map(citationId => ({
        citationId, label: bundle.group.citations[citationId]?.label ?? citationId,
      })),
    })),
  }
}

function prose(bundle, ids) {
  const lines = ids.map(id => {
    const cite = bundle.group.citations[id]
    const book = bundle.group.books.find(item => item.id === cite.bookId)
    return `《${book.title}》的 citationId 是 ${cite.id}，原句为“${cite.quote}”`
  })
  lines.push('借外物和请老师，都是补上自己一时做不到的那一步。')
  return lines.join('\n')
}

function mcpToolCall({ server = 'zhimo_p80', tool, arguments: args = {}, status = 'completed', text, error }) {
  const item = {
    id: nextId('call'), type: 'mcpToolCall', server, tool, status, arguments: args, durationMs: 5,
    error: error === undefined ? null : error,
  }
  if (text !== undefined) item.result = { content: [{ type: 'text', text }], structuredContent: null }
  return item
}

function agentMessage(text, phase = 'final_answer') {
  return { id: nextId('msg'), type: 'agentMessage', text, phase }
}

function readingItems(bundle, { ids = [helpId, askId], concepts, answer } = {}) {
  return [
    {
      id: nextId('user'), type: 'userMessage',
      content: [{ type: 'text', text: '请找出《劝学》善假于物和《师说》解惑的出处并回查原句。' }],
    },
    { id: nextId('rs'), type: 'reasoning', summary: ['先取书组地图。'], content: [] },
    agentMessage('先查看书组地图，再按编号回查。', 'commentary'),
    mcpToolCall({ tool: 'get_group_map', arguments: {}, text: JSON.stringify(groupMap(bundle, concepts)) }),
    ...ids.map(id => mcpToolCall({
      tool: 'find_source', arguments: { citationId: id }, text: JSON.stringify([sourceHit(bundle, id)]),
    })),
    agentMessage(answer ?? prose(bundle, ids)),
  ]
}

function replaceFind(bundle, id, hit, options) {
  const items = readingItems(bundle, options)
  const index = items.findIndex(item => item.tool === 'find_source' && item.arguments?.citationId === id)
  items[index] = mcpToolCall({
    tool: 'find_source', arguments: { citationId: id }, text: JSON.stringify([hit]),
  })
  return items
}

test('地图先于回查，两书真实原句和编号通过', () => {
  const bundle = sampleBundle()
  const help = bundle.group.citations[helpId]
  const ask = bundle.group.citations[askId]
  assert.equal(help.quote, helpQuote)
  assert.equal(ask.quote, askQuote)
  assert.equal(help.bookId, 'xun')
  assert.equal(ask.bookId, 'han')
  assert.equal(bundle.sources.find(doc => doc.id === help.sourceId).blocks[help.block].text.startsWith(help.quote, help.offset), true)
  assert.equal(bundle.sources.find(doc => doc.id === ask.sourceId).blocks[ask.block].text.startsWith(ask.quote, ask.offset), true)
  const helpHit = sourceHit(bundle, helpId)
  const askHit = sourceHit(bundle, askId)
  assert.equal(helpHit.quote, help.quote)
  assert.equal(askHit.quote, ask.quote)
  assert.equal(helpHit.context.startsWith(helpHit.quote, helpHit.offset), true)
  assert.equal(askHit.context.startsWith(askHit.quote, askHit.offset), true)

  const result = verifyReading(readingItems(bundle))
  assert.deepEqual(result, {
    calls: ['get_group_map', 'find_source', 'find_source'],
    citations: [helpId, askId],
  })
})

test('未标阶段的最终答复仍然有效', () => {
  const bundle = sampleBundle()
  const items = readingItems(bundle)
  delete items.at(-1).phase
  assert.deepEqual(verifyReading(items).citations, [helpId, askId])
})

test('同一概念下可选用另一条有原文锚点的引文', () => {
  const items = readingItems(sampleBundle(), { ids: ['boat', askId] })
  assert.deepEqual(verifyReading(items).citations, ['boat', askId])
})

test('来自两本书但与指定概念无关的原句不能代替目标引文', () => {
  const items = readingItems(sampleBundle(), { ids: ['steps', 'teacher'] })
  assert.throws(() => verifyReading(items), /缺少两书的已回查引文/)
})

test('回查先于地图被拒绝', () => {
  const bundle = sampleBundle()
  const items = readingItems(bundle)
  const mapAt = items.findIndex(item => item.tool === 'get_group_map')
  const [mapItem] = items.splice(mapAt, 1)
  const findAt = items.findIndex(item => item.tool === 'find_source')
  items.splice(findAt + 1, 0, mapItem)
  assert.throws(() => verifyReading(items), /查引文前需先从地图获得编号/)
})

test('地图没有给出的编号不能回查', () => {
  const bundle = sampleBundle()
  const concepts = bundle.group.concepts.filter(concept => concept.bookId === 'xun')
  const items = readingItems(bundle, { concepts, ids: [helpId, askId] })
  assert.throws(() => verifyReading(items), /查引文前需先从地图获得编号/)
})

test('地图未授权的越界编号在回查前被拒绝', () => {
  const bundle = sampleBundle()
  const items = readingItems(bundle, { ids: [helpId] })
  items.splice(-1, 0, mcpToolCall({
    tool: 'find_source', arguments: { citationId: 'another-group:unknown' },
    text: JSON.stringify([{ citationId: 'another-group:unknown', quote: '越界原句。', bookId: 'other', sourceId: 'missing', block: 0, offset: 0 }]),
  }))
  assert.throws(() => verifyReading(items), /查引文前需先从地图获得编号/)
})

test('损坏地图塞入越界编号后，伪造锚点不能通过', () => {
  const bundle = sampleBundle()
  const concepts = [
    ...bundle.group.concepts,
    { id: 'foreign', title: '越界', bookId: 'other', citations: ['another-group:unknown'] },
  ]
  const items = readingItems(bundle, { concepts, ids: [helpId, askId] })
  items.splice(-1, 0, mcpToolCall({
    tool: 'find_source', arguments: { citationId: 'another-group:unknown' },
    text: JSON.stringify([{
      citationId: 'another-group:unknown', label: '越界', quote: '不存在的原句。',
      bookId: 'other', sourceId: 'missing', block: 0, offset: 0, context: '不存在的原句。',
    }]),
  }))
  assert.throws(() => verifyReading(items), /地图包含越界或错书的引文编号/)
  const crossed = bundle.group.concepts.map(concept => concept.id === 'use'
    ? { ...concept, citations: [...concept.citations, askId] }
    : concept)
  assert.throws(() => verifyReading(readingItems(bundle, { concepts: crossed })), /地图包含越界或错书的引文编号/)
})

test('损坏的地图结构被拒绝', () => {
  const bundle = sampleBundle()
  const items = readingItems(bundle)
  const mapCall = items.find(item => item.tool === 'get_group_map')
  mapCall.result = { content: [{ type: 'text', text: JSON.stringify({ title: bundle.group.title }) }], structuredContent: null }
  assert.throws(() => verifyReading(items), /书组地图缺少概念/)
  const noRefs = groupMap(bundle)
  noRefs.concepts = noRefs.concepts.map(({ references, ...concept }) => concept)
  mapCall.result = { content: [{ type: 'text', text: JSON.stringify(noRefs) }], structuredContent: null }
  assert.throws(() => verifyReading(items), /书组地图缺少引文列表/)
})

test('错误锚点不能通过', () => {
  const bundle = sampleBundle()
  const wrongOffset = sourceHit(bundle, helpId)
  wrongOffset.offset = 0
  const askSource = bundle.sources.find(doc => doc.id === bundle.group.citations[askId].sourceId)
  const outOfRange = sourceHit(bundle, askId)
  outOfRange.block = askSource.blocks.length
  const swappedBook = sourceHit(bundle, helpId)
  swappedBook.bookId = 'han'
  swappedBook.sourceId = 'learning-han'
  const truncated = sourceHit(bundle, askId)
  truncated.quote = askQuote.slice(0, -1)
  for (const [id, hit] of [[helpId, wrongOffset], [askId, outOfRange], [helpId, swappedBook], [askId, truncated]]) {
    assert.throws(() => verifyReading(replaceFind(bundle, id, hit)), /回查结果与公版原文位置不符/)
  }
  const doubled = readingItems(bundle)
  const helpCall = doubled.find(item => item.arguments?.citationId === helpId)
  helpCall.result = {
    content: [{ type: 'text', text: JSON.stringify([sourceHit(bundle, helpId), sourceHit(bundle, 'boat')]) }],
    structuredContent: null,
  }
  assert.throws(() => verifyReading(doubled), /回查结果与公版原文位置不符/)
})

test('未授权服务名不能通过', () => {
  const bundle = sampleBundle()
  for (const tool of ['get_group_map', 'find_source']) {
    const items = readingItems(bundle)
    items.find(item => item.tool === tool).server = 'zhimo-p80'
    assert.throws(() => verifyReading(items), /读书回合调用了未授权的 MCP 服务/)
  }
})

test('无工具直接编出真实原句和编号被拒绝', () => {
  const bundle = sampleBundle()
  const items = [
    {
      id: nextId('user'), type: 'userMessage',
      content: [{ type: 'text', text: '请比较两书。' }],
    },
    agentMessage(prose(bundle, [helpId, askId])),
  ]
  assert.throws(() => verifyReading(items), /缺少两书的已回查引文或答复未带回原句及编号/)
})

test('只查地图或只回查一书却写全两书被拒绝', () => {
  const bundle = sampleBundle()
  const memorized = prose(bundle, [helpId, askId])
  assert.throws(() => verifyReading(readingItems(bundle, { ids: [], answer: memorized })), /缺少两书的已回查引文或答复未带回原句及编号/)
  assert.throws(() => verifyReading(readingItems(bundle, { ids: [helpId], answer: memorized })), /缺少两书的已回查引文或答复未带回原句及编号/)
})

test('同一本书的两条真实引文不能凑成两书', () => {
  const bundle = sampleBundle()
  assert.throws(() => verifyReading(readingItems(bundle, { ids: [helpId, 'boat'] })), /缺少两书的已回查引文或答复未带回原句及编号/)
})

test('答复里的原句必须与公版逐字一致', () => {
  const bundle = sampleBundle()
  const text = prose(bundle, [helpId, askId]).replace(askQuote, askQuote.slice(0, -1))
  assert.throws(() => verifyReading(readingItems(bundle, { answer: text })), /缺少两书的已回查引文或答复未带回原句及编号/)
})

test('编号按整词判断，不能从更长单词里截出', () => {
  const bundle = sampleBundle()
  const help = bundle.group.citations[helpId]
  const ask = bundle.group.citations[askId]
  const text = [
    `《劝学》的 citationId 是 ${help.id}，原句为“${help.quote}”`,
    `《师说》原句为“${ask.quote}”`,
    'The task is only to compare them.',
  ].join('\n')
  assert.equal(text.includes(askId), true)
  assert.equal(/(^|[^A-Za-z0-9])ask([^A-Za-z0-9]|$)/.test(text), false)
  assert.throws(() => verifyReading(readingItems(bundle, { answer: text })), /缺少两书的已回查引文或答复未带回原句及编号/)
})

test('最终答复必须写在全部回查之后', () => {
  const bundle = sampleBundle()
  const early = readingItems(bundle)
  const answer = early.pop()
  const findAt = early.findIndex(item => item.tool === 'find_source')
  early.splice(findAt, 0, answer)
  assert.throws(() => verifyReading(early), /缺少最终答复/)
  const commentary = readingItems(bundle)
  commentary.at(-1).phase = 'commentary'
  assert.throws(() => verifyReading(commentary), /缺少最终答复/)
  const trailing = readingItems(bundle)
  trailing.push(agentMessage('查完了。'))
  assert.throws(() => verifyReading(trailing), /缺少两书的已回查引文或答复未带回原句及编号/)
})

test('用户消息和工具回执里的原句不能代替模型答复', () => {
  const bundle = sampleBundle()
  const written = prose(bundle, [helpId, askId])
  const items = readingItems(bundle, { answer: '查完了。' })
  items[0].content[0].text = written
  assert.throws(() => verifyReading(items), /缺少两书的已回查引文或答复未带回原句及编号/)
})

test('损坏或未完成的工具回执被拒绝', () => {
  const bundle = sampleBundle()
  const broken = (mutate, pattern) => {
    const items = readingItems(bundle)
    mutate(items.find(item => item.tool === 'find_source'))
    assert.throws(() => verifyReading(items), pattern)
  }
  broken(call => { call.result = { content: [{ type: 'text', text: '{' }], structuredContent: null } }, /工具返回值不可解析/)
  broken(call => { call.result = { content: [], structuredContent: null } }, /工具缺少成功回执/)
  broken(call => { call.result = { content: [{ type: 'image', data: 'abcd', mimeType: 'image/png' }] } }, /工具缺少成功回执/)
  broken(call => { call.status = 'inProgress' }, /工具缺少成功回执/)
  broken(call => {
    call.status = 'failed'
    call.error = null
    call.result = { content: [{ type: 'text', text: '引文不在试读书组内。' }] }
  }, /工具缺少成功回执/)
  broken(call => { call.error = { message: '工具失败。' } }, /工具缺少成功回执/)
  broken(call => { call.result = { ...call.result, isError: true } }, /工具缺少成功回执/)
})
