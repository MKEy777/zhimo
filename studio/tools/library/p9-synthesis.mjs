// Local stand-in for P9 link and compare calls. It reads only the payload already
// built in this process and never opens a network client.
import assert from 'node:assert/strict'
import { globalStudy } from '../../server/knowledge/global.ts'
import { synthesizeConcepts } from '../../server/knowledge/synthesize.ts'
import { InvalidReply } from '../../server/composition/schema.ts'
import { UnitExhausted } from '../../server/research/contract.ts'

const forbiddenNames = ['价值分歧', '多种资本', '剩余价值与 r>g', '熊彼特佩雷斯', '诺思置身事内', '技术收益', '资本论三卷']
const watchedKeys = new Set(['title', 'topic', 'question', 'label'])

function matchQuote(index, payloadQuote) {
  const exact = index.get(payloadQuote)
  if (exact) return [exact]
  if (!String(payloadQuote).endsWith('…')) return []
  const prefix = String(payloadQuote).slice(0, -1)
  return [...index.values()].filter(item => item.quote.startsWith(prefix))
}

function watchedText(value, leaks) {
  if (typeof value !== 'string') return
  for (const name of forbiddenNames) if (value.includes(name)) leaks.add(name)
}

function scanPayload(payload, leaks) {
  const walk = (value, key) => {
    if (typeof value === 'string') {
      if (watchedKeys.has(key)) watchedText(value, leaks)
      return
    }
    if (!value || typeof value !== 'object') return
    if (Array.isArray(value)) {
      for (const item of value) walk(item, key)
      return
    }
    for (const [child, inner] of Object.entries(value)) walk(inner, child)
  }
  walk(payload, '')
}

function clusterReply(items, index) {
  const unmatched = []
  const buckets = new Map()
  for (const item of items) {
    const hits = matchQuote(index, item.quote)
    if (hits.length !== 1) {
      unmatched.push(item.n)
      continue
    }
    const list = buckets.get(hits[0].caseId) ?? []
    list.push(item.n)
    buckets.set(hits[0].caseId, list)
  }
  if (unmatched.length) {
    // A second pass sends headings, not the original anchors. Keep those headings apart.
    return { groups: items.map(item => ({ title: item.title, items: [item.n] })) }
  }
  return {
    groups: [...buckets.keys()].sort().map((caseId, position) => ({
      title: `分组${position + 1}`, items: buckets.get(caseId),
    })),
  }
}

function compareReply(rows, index, fault) {
  if (fault === 'omit') return { relations: [], independent: [], open: [] }
  if (fault === 'bad-index') return { relations: [{ left: rows[0].n, right: rows[1].n, leftQuote: 1, rightQuote: 9,
    type: '不可比', explanation: '两侧序号没有对应的原句。' }], independent: [], open: [] }
  if (fault === 'marker') return { relations: [{ left: rows[0].n, right: rows[1].n, leftQuote: 1, rightQuote: 1,
    type: '不可比', explanation: '此处不该写入 @C1。' }], independent: [], open: [] }
  const located = rows.map(row => {
    const hits = matchQuote(index, row.evidence?.[0]?.quote)
    return { row, hit: hits.length === 1 ? hits[0] : undefined }
  })
  if (located.some(item => !item.hit)) return { relations: [], independent: rows.map(row => row.n), open: [] }
  if (fault === 'premise') {
    const [left, right] = located
    return { relations: [{ left: left.row.n, right: right.row.n, leftQuote: 1, rightQuote: 1, type: '前提',
      explanation: `${left.row.book}与${right.row.book}不属于同书前提。` }], independent: [], open: [] }
  }
  if (fault === 'same-book') {
    const grouped = [...bucketsOf(located.map(item => ({ ...item, hit: { ...item.hit, caseId: item.hit.bookId } })))]
    const pair = grouped.find(members => members.length >= 2) ?? located
    const [left, right] = pair
    return { relations: [{ left: left.row.n, right: right.row.n, leftQuote: 1, rightQuote: 1, type: '辨析',
      explanation: `${left.row.book}的两处不能在跨书批次里单独合并。` }], independent: [], open: [] }
  }
  const relations = []
  for (const members of bucketsOf(located)) {
    const sorted = [...members].sort((a, b) => a.hit.claimId < b.hit.claimId ? -1 : 1)
    const severalBooks = new Set(sorted.map(item => item.hit.bookId)).size > 1
    for (let offset = 1; offset < sorted.length && relations.length < 4; offset++) {
      const left = sorted[0]
      const right = sorted[offset]
      if (severalBooks && left.hit.bookId === right.hit.bookId) continue
      relations.push({ left: left.row.n, right: right.row.n, leftQuote: 1, rightQuote: 1,
        type: left.hit.bookId === right.hit.bookId ? '辨析' : '不可比',
        explanation: `${left.row.book}与${right.row.book}的这两处原句不能互换，两侧出处都保留。` })
    }
  }
  const used = new Set(relations.flatMap(row => [row.left, row.right]))
  return { relations, independent: rows.filter(row => !used.has(row.n)).map(row => row.n), open: [] }
}

function bucketsOf(located) {
  const buckets = new Map()
  for (const item of located) {
    const list = buckets.get(item.hit.caseId) ?? []
    list.push(item)
    buckets.set(item.hit.caseId, list)
  }
  return buckets.values()
}

function reviewReply(check, fault) {
  return { decisions: check.comparisons.map(row => ({ n: row.n, accept: fault !== 'reject-audit',
    ...(fault === 'reject-audit' ? { reason: '两侧原文不能并成同一判断。' } : {}) })) }
}

function senseReply(senses) {
  const names = senses.map(row => row.book)
  return { synthesis: `${names[0]}与${names[names.length - 1]}的词义保留各自出处。`, common: null,
    difference: `${names[0]}与${names[names.length - 1]}的对象不同。` }
}

function localRun(index, leaks, options) {
  const fault = options.fault
  const observed = { localRequests: 0, operations: [] }
  const abort = new AbortController()
  const run = {
    ctx: null, signal: abort.signal, coverage() {},
    async unit(_spec, execute) {
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          return await execute({
            ...run.ctx,
            complete: async (system, prompt) => {
              observed.localRequests++
              const payload = JSON.parse(prompt)
              observed.operations.push(payload.operation)
              if (!fault && options.trackNames !== false) scanPayload(payload, leaks)
              if (payload.operation === 'cluster-issue' || payload.operation === 'cluster-sense') {
                if (options.matrix) {
                  const groups = Object.entries(Object.groupBy(payload.items, item => item.title))
                    .map(([title, items]) => ({ title, items: items.map(item => item.n) }))
                  return JSON.stringify({ groups })
                }
                return JSON.stringify(clusterReply(payload.items, index))
              }
              if (payload.operation === 'global-compare') {
                if (payload.cross) {
                  assert.match(system, /每条关系的两侧必须来自不同书/)
                  assert.doesNotMatch(system, /前提|因果|辨析/)
                } else {
                  assert.match(system, /这是同书批次.*前提、因果、辨析/)
                }
                if (options.matrix) {
                  const first = payload.rows[0]
                  const second = payload.rows.find(row => row.book !== first.book) ?? payload.rows[1]
                  return JSON.stringify({ relations: [{ left: first.n, right: second.n, type: '未决',
                    explanation: '按旧目录同章归组，仅核查出处与处理覆盖。' }],
                    independent: payload.rows.filter(r => r !== first && r !== second).map(r => r.n) })
                }
                return JSON.stringify(compareReply(payload.rows, index, fault))
              }
              if (payload.operation === 'global-review') return JSON.stringify(reviewReply(payload, fault))
              if (payload.operation === 'sense-synthesis') return JSON.stringify(senseReply(payload.senses))
              throw new Error('unexpected-operation')
            },
          }, attempt)
        } catch (error) {
          if (!(error instanceof InvalidReply) || attempt === 2) {
            if (error instanceof InvalidReply) throw new UnitExhausted('invalid-local-reply')
            throw error
          }
        }
      }
      throw new UnitExhausted('invalid-local-reply')
    },
  }
  return { run, observed }
}

function pairId(left, right) {
  return [left, right].sort().join('|')
}

export async function runLinked(prepared, options = {}) {
  const { claims, concepts, reading, outline, index, contains } = prepared
  const leaks = new Set()
  const previous = globalThis.fetch
  let fetchCalls = 0
  globalThis.fetch = async () => {
    fetchCalls++
    throw new Error('p9-offline')
  }
  try {
    const { run, observed } = localRun(index, leaks, options)
    const ctx = { id: 'offline-p9', question: outline.question, books: reading.books, sources: reading.sources,
      maxInputChars: 24000, maxTokens: 2048, complete: async () => { throw new Error('escaped-model-call') },
      search: async () => { throw new Error('escaped-search') } }
    run.ctx = ctx
    const gaps = []
    const dependencies = []
    const conceptEntries = await synthesizeConcepts(run, reading, { ...prepared.knowledge, concepts }, outline, dependencies, gaps)
    const linked = await globalStudy(run, reading, prepared.knowledge, outline, conceptEntries, dependencies, gaps)
    const findings = linked.findings.map(finding => {
      const left = prepared.knowledge.citations.get(finding.leftRef)
      const right = prepared.knowledge.citations.get(finding.rightRef)
      const leftClaim = prepared.byClaim.get(finding.left)
      const rightClaim = prepared.byClaim.get(finding.right)
      const bilateral = Boolean(left && right && leftClaim && rightClaim &&
        reading.sources.find(source => source.id === left.sourceId)?.blocks[left.block]?.text.startsWith(left.quote, left.offset) &&
        reading.sources.find(source => source.id === right.sourceId)?.blocks[right.block]?.text.startsWith(right.quote, right.offset) &&
        contains(left.bookId, left.quote) && contains(right.bookId, right.quote))
      return { pair: pairId(finding.left, finding.right), type: finding.type, bilateral,
        left: finding.left, right: finding.right, leftBook: leftClaim?.bookId, rightBook: rightClaim?.bookId,
        leftSource: left?.sourceId, rightSource: right?.sourceId, leftChapter: leftClaim?.chapter, rightChapter: rightClaim?.chapter,
        caseId: leftClaim?.caseId }
    })
    const linkedConcepts = conceptEntries.filter(entry => entry.sections[3].lines.some(line => line.citations.length >= 2)).length
    return { findings, checked: linked.checked, gaps: gaps.length, linkedConcepts, fetchCalls,
      localRequests: observed.localRequests, operations: [...new Set(observed.operations)], hiddenLeaks: [...leaks],
      claimCount: claims.length, conceptCount: concepts.length }
  } finally {
    globalThis.fetch = previous
  }
}
