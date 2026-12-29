import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import Fastify from 'fastify'
import { validRange, type NoteSearchRow, type ReadingTarget } from '../shared/location.js'
import type { SearchErrorBody, SearchResponse } from '../shared/search.js'
import type { ReadingBundle } from '../shared/types.js'
import { registerReader } from '../server/reader.js'
import { sampleBundle } from '../server/sample.js'
import {
  buildSnippet,
  findBlockMatches,
  groupIndexFilePath,
  normalizeText,
  normalizeWithMap,
  registerSearch,
  SearchAbortedError,
} from '../server/search/index.js'
import { SearchClient } from '../server/search/client.js'
import { buildFacets, computeDynamicRevision, computeSourceRevision } from '../server/search/revision.js'

function makeRichSyntheticBundle(groupId = 'synth-group'): ReadingBundle {
  const base = sampleBundle()
  base.group.id = groupId
  base.group.sample = false
  base.group.title = '政治经济学与学习方法合读'
  base.group.books = [
    { id: 'xun', title: '劝学', author: '荀子' },
    { id: 'han', title: '师说', author: '韩愈' },
    { id: 'cap', title: '资本论', author: '马克思' },
  ]
  base.group.concepts.push(
    {
      id: 'capital-concept',
      title: '资本',
      aliases: ['Capital', '資本', '增殖价值'],
      bookId: 'cap',
      definition: '能够带来剩余价值的价值，在流通中不断增殖。',
      example: '货币转化为资本，投入生产资料与劳动力。',
      distinction: '区别于一般商品流通中的普通货币。',
      citations: [],
      links: [],
    },
    {
      id: 'surplus-concept',
      title: '剩余价值',
      aliases: ['Surplus Value', '剩餘價值'],
      bookId: 'cap',
      definition: '雇佣工人创造的超过劳动力价值的价值部分。',
      citations: [],
      links: [],
    },
  )
  base.group.chapters.push({
    id: 'ch-edge',
    title: '边角字符与重复命中',
    blocks: [
      {
        id: 'edge-repeat',
        kind: 'p',
        text: '资本产生资本，资本在流通过程中再生产资本；测试100%和"OR NOT * () ^"以及aaaa。',
        terms: [],
        citations: [],
      },
      {
        id: 'edge-unicode',
        kind: 'p',
        text: '代理对𠀀𠀁测试与组合字符e\u0301，繁體臺灣裡面為什麼發展頭髮乾隆，稀有字甲㗲乙，土耳其İstanbul与Capital。',
        terms: [],
        citations: [],
      },
      {
        id: 'edge-heading',
        kind: 'h2',
        text: '资本',
        terms: [],
        citations: [],
      },
    ],
  })
  base.sources.push(
    {
      id: 'src-cap-vol1',
      title: '资本论·第一卷',
      bookId: 'cap',
      blocks: [
        { text: '资本不是物，而是一定的社会的生产关系。资本在运动中保存并增殖自己。', label: '第一篇', page: 12 },
        { text: '剩余价值的生产以劳动力成为商品为前提，生产资料集中在少数人手中。', label: '第三篇', page: 45, ocr: true },
        { text: 'Capital circulates as M-C-M\' with 100% literal punctuation "OR NOT" and aaaa.', label: '英文对照', page: 88 },
        { text: '繁體原著：資本與剩餘價值，善假於物，臺灣與裡面，以及代理對𠀀𠀁資本。', label: '繁体节录', page: 102 },
      ],
    },
    {
      id: 'src-cap-vol2',
      title: '资本论·第二卷',
      bookId: 'cap',
      blocks: [
        { text: '资本的循环过程包括货币资本、生产资本和商品资本三个阶段。', label: '第一篇', page: 3 },
        { text: '生产资料与消费资料的交换维持社会总资本的再生产。', label: '第三篇', page: 201 },
      ],
    },
  )
  return base
}

function makeTenBooksScaleBundle(groupId = 'ten-books-synth'): ReadingBundle {
  const books = Array.from({ length: 10 }, (_, idx) => ({
    id: `b${String(idx + 1).padStart(2, '0')}`,
    title: `经典原著第${idx + 1}部`,
    author: `作者${idx + 1}`,
  }))
  const templates = [
    '资本在流通过程中不断增殖，工人出卖劳动力，创造出超过自身劳动力价值的剩余价值。商品交换遵循等价原则，生产资料归资本家所有。',
    '人在社会关系的总和中存在，劳动不仅改造自然界，也改造人的本质。分工使生产力大幅提高，同时也造成劳动异化与对立。',
    '商品具有使用价值与价值二重性。社会必要劳动时间决定商品的价值量，货币作为一般等价物在市场流通中发挥职能。',
    '历史唯物主义指出，生产力决定生产关系，经济基础决定上层建筑。当旧的生产关系束缚生产力发展时，社会变革就会到来。',
    'Capital accumulates through surplus value extraction. The circulation of commodities (C-M-C) differs fundamentally from M-C-M prime.',
    '吾嘗終日而思矣，不如須臾之所學也。資本與剩餘價值在歷史長河中不斷演變，生產資料之歸屬決定社會結構。',
  ]

  // 12 physical sources, 34,489 blocks total (~4.66M UTF-16 chars)
  const totalBlocks = 34_489
  const sourceCount = 12
  const perSource = Math.floor(totalBlocks / sourceCount)
  const remainder = totalBlocks % sourceCount
  const sources = []
  let globalIdx = 0

  for (let s = 0; s < sourceCount; s++) {
    const count = perSource + (s < remainder ? 1 : 0)
    const blocks = new Array<{ text: string; label?: string; page?: number }>(count)
    for (let b = 0; b < count; b++) {
      let text = `卷${s + 1}段${b}：` + templates[globalIdx % templates.length] + ' ' + templates[(globalIdx + 2) % templates.length]
      if (globalIdx % 5 === 0) text += ' 资本与资本的关系。'
      if (globalIdx % 27 === 0) text += ' 剩余价值的秘密在于劳动力商品。'
      if (globalIdx % 53 === 0) text += ' 生产资料公有制与私有制。'
      blocks[b] = {
        text,
        label: b % 100 === 0 ? `第 ${Math.floor(b / 100) + 1} 节` : undefined,
        page: Math.floor(b / 10) + 1,
      }
      globalIdx++
    }
    sources.push({
      id: `src-${String(s + 1).padStart(2, '0')}`,
      title: `实体卷册 ${s + 1}`,
      bookId: books[s % books.length].id,
      blocks,
    })
  }

  const concepts = Array.from({ length: 180 }, (_, idx) => ({
    id: `c-${idx}`,
    title: idx === 0 ? '资本' : idx === 1 ? '剩余价值' : `概念词条${idx}`,
    aliases: idx === 0 ? ['Capital', '資本'] : [`别名${idx}`],
    bookId: books[idx % books.length].id,
    definition: `关于概念${idx}的释义，涉及人、资本、剩余价值与生产资料的讨论。`,
    citations: [],
    links: [],
  }))

  const chapters = Array.from({ length: 14 }, (_, c) => ({
    id: `ch${String(c).padStart(2, '0')}`,
    title: c === 0 ? '导读：如何读这份精华' : `第 ${c} 章 专题讨论`,
    blocks: Array.from({ length: 24 }, (_, b) => ({
      id: `p-${c}-${b}`,
      kind: b === 0 ? ('h3' as const) : ('p' as const),
      text: `第${c}章第${b}段正文：这里讨论人、资本、剩余价值与生产资料的关系。`,
      terms: [],
      citations: [],
    })),
  }))

  return {
    group: {
      id: groupId,
      sample: false,
      title: '十书合成压测卷',
      description: '合成十书规模夹具，用于离线检索准确性与性能测试。',
      books,
      chapters,
      concepts,
      citations: {},
    },
    sources,
  }
}

function countLiteralOracle(text: string, query: string): number {
  let count = 0
  let idx = text.indexOf(query)
  while (idx !== -1) {
    count++
    idx = text.indexOf(query, idx + query.length)
  }
  return count
}

test('normalize 与 UTF-16 映射覆盖简繁、大小写、代理对、组合字符、长度变化及不可映射边界', () => {
  // Idempotency and substring homomorphism across S/T + TW/HK variants
  const zhOpts = { ignoreCase: false, zhVariant: true }
  const bothOpts = { ignoreCase: true, zhVariant: true }
  const samples = [
    ['资本', '資本'],
    ['剩余价值', '剩餘價值'],
    ['善假于物', '善假於物'],
    ['台湾', '臺灣'],
    ['台湾', '台灣'],
    ['里面', '裡面'],
    ['里面', '裏面'],
    ['为什么', '為什麼'],
    ['发展', '發展'],
    ['头发', '頭髮'],
    ['干净', '乾淨'],
    ['后面', '後面'],
  ]
  for (const [s, t] of samples) {
    assert.equal(normalizeText(s, zhOpts), normalizeText(t, zhOpts), `${s} 应与 ${t} 简繁互通`)
    assert.equal(normalizeText(normalizeText(t, zhOpts), zhOpts), normalizeText(t, zhOpts), `${t} 应满足幂等`)
    assert.equal(normalizeWithMap(t, zhOpts).norm, normalizeText(t, zhOpts))
  }
  // Substring preservation: '乾' must match inside '乾隆'
  assert.ok(normalizeText('乾隆', zhOpts).includes(normalizeText('乾', zhOpts)))

  // Length-changing OpenCC BMP -> Astral mapping ('㗲' UTF-16 len 1 -> '𠵾' UTF-16 len 2)
  const lenText = '甲㗲乙'
  const lenHit = findBlockMatches(lenText, null, normalizeText('𠵾', zhOpts), zhOpts)
  assert.equal(lenHit.totalCount, 1)
  assert.equal(lenHit.matches[0].mapped, true)
  assert.equal(lenHit.matches[0].from, 1)
  assert.equal(lenHit.matches[0].to, 2)
  assert.equal(lenHit.matches[0].text, '㗲')
  assert.equal(validRange(lenText, lenHit.matches[0].from, lenHit.matches[0].to, lenHit.matches[0].text), true)

  const afterHit = findBlockMatches(lenText, null, normalizeText('乙', zhOpts), zhOpts)
  assert.equal(afterHit.matches[0].from, 2)
  assert.equal(afterHit.matches[0].to, 3)
  assert.equal(afterHit.matches[0].text, '乙')

  // Surrogate pair and combining mark UTF-16 offsets and snippet safety
  const surrogateText = '前'.repeat(40) + '𠀀𠀁资本e\u0301' + '后'.repeat(40)
  const sHit = findBlockMatches(surrogateText, null, '𠀀𠀁资本e\u0301', { ignoreCase: false, zhVariant: false })
  assert.equal(sHit.totalCount, 1)
  assert.equal(sHit.matches[0].mapped, true)
  assert.equal(
    validRange(surrogateText, sHit.matches[0].from, sHit.matches[0].to, sHit.matches[0].text),
    true,
  )
  assert.equal(
    sHit.matches[0].snippet.slice(sHit.matches[0].highlightFrom, sHit.matches[0].highlightTo),
    '𠀀𠀁资本e\u0301',
  )
  // Verify buildSnippet never splits a surrogate pair right on the edge
  const edgeSurrogate = '𠀀'.repeat(25) + '目标' + '𠀁'.repeat(25)
  const targetAt = edgeSurrogate.indexOf('目标')
  const snip = buildSnippet(edgeSurrogate, targetAt, targetAt + 2, 11)
  assert.equal(snip.snippet.slice(snip.highlightFrom, snip.highlightTo), '目标')
  for (let i = 0; i < snip.snippet.length; i++) {
    const code = snip.snippet.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = snip.snippet.charCodeAt(i + 1)
      assert.ok(next >= 0xdc00 && next <= 0xdfff, 'snippet 不得截断高代理')
      i++
    } else {
      assert.ok(!(code >= 0xdc00 && code <= 0xdfff), 'snippet 不得出现孤立低代理')
    }
  }

  // Case-folding expansion boundary ('İ' -> 'i\u0307'): searching 'i' flags unmapped for 'İ' and mapped for 'capital'
  const turkish = 'İstanbul capital'
  const ciHit = findBlockMatches(turkish, null, normalizeText('i', bothOpts), bothOpts)
  assert.equal(ciHit.totalCount, 2)
  assert.equal(ciHit.matches[0].mapped, false)
  assert.equal(ciHit.matches[0].from, 0)
  assert.equal(ciHit.matches[0].to, 1)
  assert.equal(ciHit.matches[0].text, 'İ')
  assert.equal(ciHit.matches[1].mapped, true)
  assert.equal(ciHit.matches[1].from, 12)
  assert.equal(ciHit.matches[1].to, 13)
  assert.equal(ciHit.matches[1].text, 'i')

  // Repeated substrings inside the same block
  const repeated = '资本产生资本，资本再增殖。'
  const repHits = findBlockMatches(repeated, null, '资本', { ignoreCase: false, zhVariant: false })
  assert.equal(repHits.totalCount, 3)
  assert.deepEqual(
    repHits.matches.map(m => [m.from, m.to, m.text]),
    [
      [0, 2, '资本'],
      [4, 6, '资本'],
      [7, 9, '资本'],
    ],
  )
  const overlapRepeat = findBlockMatches('aaaa', null, 'aa', { ignoreCase: false, zhVariant: false })
  assert.equal(overlapRepeat.totalCount, 2)
  assert.deepEqual(
    overlapRepeat.matches.map(m => [m.from, m.to]),
    [
      [0, 2],
      [2, 4],
    ],
  )
})

test('全文检索接口：范围、筛选、排序、重复子串、标点、简繁、大小写、跨组隔离与校验', async t => {
  const db = new DatabaseSync(':memory:')
  const app = Fastify()
  const synth = makeRichSyntheticBundle('g-main')
  const other = sampleBundle()
  other.group.id = 'g-other'
  other.group.chapters[0].blocks[0].text = '其他书组专属词OTHER_GROUP_SECRET_TOKEN'

  let notes: NoteSearchRow[] = [
    {
      id: 'n1',
      body: '记录关于资本与善假于物的读书疑问',
      excerpt: '资本产生资本',
      tags: ['疑问', '资本'],
      revision: 1,
    },
    {
      id: 'n2',
      body: '普通笔记只含学习方法',
      excerpt: '故不积跬步',
      tags: ['方法'],
      revision: 1,
    },
  ]

  const getBundle = registerReader(app, db, [synth, other])
  registerSearch(app, getBundle, groupId => (groupId === 'g-main' ? notes : []))
  t.after(async () => {
    await app.close()
    db.close()
  })

  const postSearch = (groupId: string, payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: `/api/groups/${groupId}/search`, payload })

  // 1. Validation & 404
  assert.equal((await postSearch('missing-group', { query: '资本' })).statusCode, 404)
  assert.equal((await postSearch('g-main', { query: '   ' })).statusCode, 400)
  assert.equal((await postSearch('g-main', { query: 'a'.repeat(201) })).statusCode, 400)
  assert.equal((await postSearch('g-main', { query: '资本', limit: 101 })).statusCode, 400)
  assert.equal((await postSearch('g-main', { query: '资本', cursor: 'not-valid-base64' })).statusCode, 400)

  // 2. Facets endpoint returns books, physical sources, chapters, public tags only
  const facetsRes = await app.inject({ method: 'GET', url: '/api/groups/g-main/search/facets' })
  assert.equal(facetsRes.statusCode, 200)
  const facetsBody = facetsRes.json()
  assert.equal(facetsBody.facets.sources.length, 4)
  assert.deepEqual(facetsBody.facets.tags, ['方法', '疑问', '资本'])
  assert.equal(facetsBody.facets.hasConcepts, true)

  // 3. Cross-group isolation: querying g-main never leaks g-other text
  const isoRes = await postSearch('g-main', { query: 'OTHER_GROUP_SECRET_TOKEN' })
  assert.equal(isoRes.statusCode, 200)
  assert.equal((isoRes.json() as SearchResponse).totalBlocks, 0)

  // 4. All-scope search for '资本' returns sectioned hits across concept, reader, note, source
  const allRes = await postSearch('g-main', { query: '资本', scope: 'all' })
  assert.equal(allRes.statusCode, 200)
  const allBody = allRes.json() as SearchResponse
  assert.ok(allBody.counts.concept.blocks >= 1)
  assert.ok(allBody.counts.reader.blocks >= 2)
  assert.ok(allBody.counts.note.blocks === 1)
  assert.ok(allBody.counts.source.blocks >= 2)
  assert.ok(allBody.totalMatches > allBody.totalBlocks, '同块多次命中时，命中次数应大于命中段数')

  // Verify exact heading/title ranked first within reader and concept
  const readerHits = allBody.items.filter(item => item.category === 'reader')
  assert.equal(readerHits[0].blockId, 'edge-heading', '精确标题命中应排在读本首位')
  const conceptHits = allBody.items.filter(item => item.category === 'concept')
  assert.equal(conceptHits[0].conceptId, 'capital-concept', '精确概念标题命中应排在概念首位')

  // Verify repeated substring inside edge-repeat has 4 distinct UTF-16 offsets
  const repeatHit = readerHits.find(item => item.blockId === 'edge-repeat')
  assert.ok(repeatHit)
  assert.equal(repeatHit.matchCount, 4)
  assert.equal(repeatHit.matches.length, 4)
  const blockText = synth.group.chapters.find(c => c.id === 'ch-edge')!.blocks.find(b => b.id === 'edge-repeat')!.text
  const starts = repeatHit.matches.map(m => m.from)
  assert.equal(new Set(starts).size, 4)
  for (const m of repeatHit.matches) {
    assert.equal(validRange(blockText, m.from, m.to, m.text), true)
    assert.equal(m.target.kind, 'reader')
    if (m.target.kind === 'reader') {
      assert.equal(m.target.from, m.from)
      assert.equal(m.target.to, m.to)
      assert.equal(m.target.text, '资本')
    }
  }

  // 5. Filters: bookId, sourceId, chapterId, tag
  const vol2Res = await postSearch('g-main', {
    query: '资本',
    scope: 'source',
    filters: { bookId: 'cap', sourceId: 'src-cap-vol2' },
  })
  const vol2Body = vol2Res.json() as SearchResponse
  assert.equal(vol2Body.totalBlocks, 2)
  assert.ok(vol2Body.items.every(item => item.sourceId === 'src-cap-vol2'))

  const tagRes = await postSearch('g-main', {
    query: '疑问',
    scope: 'note',
    filters: { tag: '疑问' },
  })
  const tagBody = tagRes.json() as SearchResponse
  assert.equal(tagBody.totalBlocks, 1)
  assert.deepEqual(tagBody.items[0].target, { kind: 'note', id: 'n1' } satisfies ReadingTarget)

  const chRes = await postSearch('g-main', {
    query: '资本',
    scope: 'reader',
    filters: { chapterId: 'borrow' },
  })
  assert.equal((chRes.json() as SearchResponse).totalBlocks, 0)

  // 6. Punctuation / SQL / FTS5 operators treated strictly as literals
  for (const literal of ['100%', '"OR NOT', '* () ^', 'M-C-M\'']) {
    const res = await postSearch('g-main', { query: literal })
    assert.equal(res.statusCode, 200)
    const body = res.json() as SearchResponse
    assert.ok(body.totalBlocks >= 1, `字面量 ${literal} 应能命中`)
    for (const hit of body.items) {
      assert.equal(hit.matches[0].text, literal)
    }
  }

  // 7. Simplified / Traditional equivalence with exact original text preserved
  const stRes = await postSearch('g-main', {
    query: '資本',
    scope: 'source',
    options: { zhVariant: true },
  })
  const stBody = stRes.json() as SearchResponse
  assert.ok(stBody.items.some(hit => hit.matches.some(m => m.text === '资本')))
  assert.ok(stBody.items.some(hit => hit.matches.some(m => m.text === '資本')))
  for (const hit of stBody.items) {
    const src = synth.sources.find(s => s.id === hit.sourceId)!
    const orig = src.blocks[hit.blockIndex!].text
    for (const m of hit.matches) {
      assert.equal(validRange(orig, m.from, m.to, m.text), true)
    }
  }

  // 8. Case-insensitive + unmappable Turkish 'İ' reader target degrades cleanly to kind:'block'
  const caseRes = await postSearch('g-main', {
    query: 'i',
    scope: 'reader',
    filters: { chapterId: 'ch-edge' },
    options: { ignoreCase: true },
  })
  const caseBody = caseRes.json() as SearchResponse
  const unicodeHit = caseBody.items.find(h => h.blockId === 'edge-unicode')
  assert.ok(unicodeHit)
  assert.equal(unicodeHit.matches[0].mapped, false)
  assert.deepEqual(unicodeHit.matches[0].target, {
    kind: 'block',
    chapterId: 'ch-edge',
    blockId: 'edge-unicode',
  })
  const mappedMatch = unicodeHit.matches.find(m => m.mapped)
  assert.ok(mappedMatch && mappedMatch.target.kind === 'reader')
})

test('分页完整性、改写/撤销、笔记变私密及并发变私密/替换书组拦截返回 409 stale', async t => {
  const db = new DatabaseSync(':memory:')
  const app = Fastify()
  const synth = makeRichSyntheticBundle('g-live')
  // Add 35 extra source blocks containing '分页词' to test multi-page cursor pagination
  const extraBlocks = Array.from({ length: 35 }, (_, i) => ({
    text: `第${i + 1}条分页词与分页词测试记录`,
    page: i + 1,
  }))
  synth.sources.push({ id: 'src-page', title: '分页测试卷', bookId: 'cap', blocks: extraBlocks })

  let publicNotes: NoteSearchRow[] = [
    {
      id: 'pub-1',
      body: '包含敏感测试标记SECRET_CANARY_9876的公开笔记',
      excerpt: '原文摘录',
      tags: ['私密前标签'],
      revision: 1,
    },
  ]

  const getBundle = registerReader(app, db, [synth])
  registerSearch(app, getBundle, groupId => (groupId === 'g-live' ? publicNotes : []))
  t.after(async () => {
    await app.close()
    db.close()
  })

  const postSearch = (payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: '/api/groups/g-live/search', payload })

  // 1. Complete pagination across pages (limit=12) with zero duplicates and zero omissions
  const seenIds = new Set<string>()
  let cursor: string | undefined
  let pageCount = 0
  let sumMatches = 0
  let firstPageCursor = ''
  while (true) {
    const res = await postSearch({ query: '分页词', scope: 'source', limit: 12, cursor })
    assert.equal(res.statusCode, 200)
    const body = res.json() as SearchResponse
    pageCount++
    if (pageCount === 1) firstPageCursor = body.nextCursor!
    for (const hit of body.items) {
      assert.equal(seenIds.has(hit.id), false, `分页不应重复返回 ${hit.id}`)
      seenIds.add(hit.id)
      sumMatches += hit.matchCount
    }
    if (!body.hasMore) {
      assert.equal(body.nextCursor, null)
      assert.equal(seenIds.size, 35)
      assert.equal(sumMatches, 70)
      break
    }
    cursor = body.nextCursor!
  }
  assert.equal(pageCount, 3)

  // Cursor bound to query/scope/filters rejects mismatched parameters with 400
  assert.equal(
    (await postSearch({ query: '资本', scope: 'source', limit: 12, cursor: firstPageCursor })).statusCode,
    400,
  )

  // 2. Local rewrite & undo via real registerReader endpoints immediately update search and invalidate old cursor
  const opening = synth.group.chapters[0].blocks[0]
  const originalText = opening.text
  const replacedText = '本地改写后出现的新词REWRITE_TOKEN_XYZ。'
  const repRes = await app.inject({
    method: 'POST',
    url: '/api/groups/g-live/replace',
    payload: { chapterId: 'borrow', blockId: opening.id, original: originalText, replacement: replacedText },
  })
  assert.equal(repRes.statusCode, 200)

  // Old cursor from before rewrite must return 409 stale
  const staleAfterEdit = await postSearch({ query: '分页词', scope: 'source', limit: 12, cursor: firstPageCursor })
  assert.equal(staleAfterEdit.statusCode, 409)
  assert.equal((staleAfterEdit.json() as SearchErrorBody).stale, true)

  // New text searchable immediately, old unique text gone
  const foundRewrite = (await postSearch({ query: 'REWRITE_TOKEN_XYZ', scope: 'reader' })).json() as SearchResponse
  assert.equal(foundRewrite.totalBlocks, 1)
  assert.equal(foundRewrite.items[0].matches[0].text, 'REWRITE_TOKEN_XYZ')

  const undoRes = await app.inject({
    method: 'POST',
    url: '/api/groups/g-live/undo',
    payload: { chapterId: 'borrow', blockId: opening.id, original: replacedText },
  })
  assert.equal(undoRes.statusCode, 200)
  const afterUndo = (await postSearch({ query: 'REWRITE_TOKEN_XYZ', scope: 'reader' })).json() as SearchResponse
  assert.equal(afterUndo.totalBlocks, 0)

  // 3. Note turning private immediately removes it from hits, counts, and facet tags
  const beforePrivate = (await postSearch({ query: 'SECRET_CANARY_9876' })).json() as SearchResponse
  assert.equal(beforePrivate.totalBlocks, 1)
  assert.ok(beforePrivate.facets.tags.includes('私密前标签'))

  const page1CursorBeforePrivate = (
    await postSearch({ query: '分页词', scope: 'source', limit: 10 })
  ).json().nextCursor as string

  publicNotes = [] // Note turned private or trashed
  const staleAfterPrivate = await postSearch({
    query: '分页词',
    scope: 'source',
    limit: 10,
    cursor: page1CursorBeforePrivate,
  })
  assert.equal(staleAfterPrivate.statusCode, 409)
  assert.equal((staleAfterPrivate.json() as SearchErrorBody).stale, true)

  const afterPrivate = (await postSearch({ query: 'SECRET_CANARY_9876' })).json() as SearchResponse
  assert.equal(afterPrivate.totalBlocks, 0)
  assert.equal(afterPrivate.totalMatches, 0)
  assert.equal(afterPrivate.facets.tags.includes('私密前标签'), false)
})

test('服务端在 worker 返回后二次校验 dynamicRevision 与 bundle 身份，拦截并发变私密/改写/换书组/删书组', async t => {
  // Scenario A: Note turns private while worker search is in flight
  {
    const app = Fastify()
    const bundle = makeRichSyntheticBundle('g-race-note')
    let noteCalls = 0
    const getNotes = (_groupId: string): NoteSearchRow[] => {
      noteCalls++
      // 1st call (pre-worker): note is still public; 2nd call (post-worker): note turned private/trashed!
      if (noteCalls === 1) {
        return [{ id: 'n-secret', body: '并发变私密INFLIGHT_PRIVATE_CANARY', excerpt: '', tags: ['秘标'], revision: 1 }]
      }
      return []
    }
    registerSearch(app, id => (id === 'g-race-note' ? bundle : undefined), getNotes)
    t.after(() => app.close())

    const res = await app.inject({
      method: 'POST',
      url: '/api/groups/g-race-note/search',
      payload: { query: 'INFLIGHT_PRIVATE_CANARY' },
    })
    assert.equal(res.statusCode, 409, '进行中笔记变私密必须拦截旧结果并返回 409')
    const rawBody = res.body
    assert.equal(rawBody.includes('INFLIGHT_PRIVATE_CANARY'), false, '409 响应绝对不得透出私密笔记文字')
    assert.equal(rawBody.includes('秘标'), false, '409 响应绝对不得透出私密标签')
    const body = res.json() as SearchErrorBody
    assert.equal(body.stale, true)
    assert.ok(body.revision)

    // Immediate retry succeeds cleanly with 0 hits
    const retry = await app.inject({
      method: 'POST',
      url: '/api/groups/g-race-note/search',
      payload: { query: 'INFLIGHT_PRIVATE_CANARY' },
    })
    assert.equal(retry.statusCode, 200)
    assert.equal((retry.json() as SearchResponse).totalBlocks, 0)
  }

  // Scenario B: Bundle identity replaced while worker search is in flight (even with same groupId)
  {
    const app = Fastify()
    const bundle1 = makeRichSyntheticBundle('g-race-bundle')
    const bundle2 = makeRichSyntheticBundle('g-race-bundle')
    let bundleCalls = 0
    const getBundle = (id: string) => {
      if (id !== 'g-race-bundle') return undefined
      bundleCalls++
      return bundleCalls === 1 ? bundle1 : bundle2
    }
    registerSearch(app, getBundle, () => [])
    t.after(() => app.close())

    const res = await app.inject({
      method: 'POST',
      url: '/api/groups/g-race-bundle/search',
      payload: { query: '资本' },
    })
    assert.equal(res.statusCode, 409, '进行中书组实例替换必须返回 409 stale')
    assert.equal((res.json() as SearchErrorBody).stale, true)
  }

  // Scenario C: Paragraph mutated in place while worker search is in flight
  {
    const app = Fastify()
    const bundle = makeRichSyntheticBundle('g-race-edit')
    let noteCalls = 0
    const getNotes = () => {
      noteCalls++
      if (noteCalls === 2) {
        // Simulate concurrent rewrite finishing before worker reply is emitted
        bundle.group.chapters[0].blocks[0].text = '并发改写已完成的新段落内容'
      }
      return []
    }
    registerSearch(app, id => (id === 'g-race-edit' ? bundle : undefined), getNotes)
    t.after(() => app.close())

    const res = await app.inject({
      method: 'POST',
      url: '/api/groups/g-race-edit/search',
      payload: { query: '自学弹琴' },
    })
    assert.equal(res.statusCode, 409, '进行中正文改写必须返回 409 stale')
    assert.equal((res.json() as SearchErrorBody).stale, true)
  }

  // Scenario D: Group deleted while worker search is in flight
  {
    const app = Fastify()
    const indexDir = mkdtempSync(join(tmpdir(), 'zhimo-search-del-race-'))
    const bundle = makeRichSyntheticBundle('g-race-del')
    let bundleCalls = 0
    const getBundle = (id: string) => {
      if (id !== 'g-race-del') return undefined
      bundleCalls++
      return bundleCalls === 1 ? bundle : undefined
    }
    registerSearch(app, getBundle, () => [], { indexDir })
    t.after(async () => {
      await app.close()
      rmSync(indexDir, { recursive: true, force: true })
    })

    const res = await app.inject({
      method: 'POST',
      url: '/api/groups/g-race-del/search',
      payload: { query: '剩余价值' },
    })
    assert.equal(res.statusCode, 404, '进行中删除书组应返回 404 并清理索引')
  }
})

test('独立派生 FTS5 磁盘索引：构建、删索引/坏索引自动回退扫描与重建、移除书组清理索引', async t => {
  const indexDir = mkdtempSync(join(tmpdir(), 'zhimo-search-fts-'))
  const db = new DatabaseSync(':memory:')
  const app = Fastify()
  const synth = makeRichSyntheticBundle('g-disk')
  const getBundle = registerReader(app, db, [synth])
  const handle = registerSearch(app, getBundle, () => [], { indexDir })
  assert.equal(handle.indexDir, indexDir)

  t.after(async () => {
    await app.close()
    db.close()
    rmSync(indexDir, { recursive: true, force: true })
  })

  const postSearch = (query: string) =>
    app.inject({ method: 'POST', url: '/api/groups/g-disk/search', payload: { query, scope: 'source' } })

  // 1. 4-char query builds and uses FTS5 trigram disk index
  const first = (await postSearch('剩余价值')).json() as SearchResponse
  assert.equal(first.engine, 'fts5')
  assert.equal(first.indexStatus, 'ready')
  assert.equal(first.totalBlocks, 1)
  const dbFile = groupIndexFilePath(indexDir, 'g-disk')
  assert.equal(existsSync(dbFile), true, '应在独立目录生成派生 SQLite 索引文件')

  // 2. Short 1-char & 2-char queries always scan directly without missing hits
  const short1 = (await postSearch('人')).json() as SearchResponse
  assert.equal(short1.engine, 'scan')
  assert.ok(short1.totalBlocks >= 2)
  const short2 = (await postSearch('资本')).json() as SearchResponse
  assert.equal(short2.engine, 'scan')
  assert.ok(short2.totalBlocks >= 2)

  // 3. Delete derived index file externally -> fallback literal scan succeeds, next query rebuilds
  rmSync(dbFile, { force: true })
  assert.equal(existsSync(dbFile), false)
  const afterDelete = (await postSearch('剩余价值')).json() as SearchResponse
  assert.equal(afterDelete.engine, 'fallback-scan')
  assert.equal(afterDelete.indexStatus, 'fallback')
  assert.equal(afterDelete.totalBlocks, first.totalBlocks)
  assert.deepEqual(afterDelete.items.map(i => i.id), first.items.map(i => i.id))

  const rebuilt1 = (await postSearch('剩余价值')).json() as SearchResponse
  assert.equal(rebuilt1.engine, 'fts5')
  assert.equal(rebuilt1.indexStatus, 'ready')
  assert.equal(existsSync(dbFile), true)

  // 4. Corrupt derived index file externally -> fallback literal scan succeeds, next query recovers
  writeFileSync(dbFile, 'CORRUPTED_SQLITE_BYTES_NOT_VALID_HEADER')
  const afterCorrupt = (await postSearch('生产资料')).json() as SearchResponse
  assert.equal(afterCorrupt.engine, 'fallback-scan')
  assert.equal(afterCorrupt.indexStatus, 'fallback')
  assert.equal(afterCorrupt.totalBlocks, 2)

  const rebuilt2 = (await postSearch('生产资料')).json() as SearchResponse
  assert.equal(rebuilt2.engine, 'fts5')
  assert.equal(rebuilt2.indexStatus, 'ready')
  assert.equal(rebuilt2.totalBlocks, 2)

  // 5. Evicting group deletes derived index file immediately
  handle.evict('g-disk')
  assert.equal(existsSync(dbFile), false, 'handle.evict 必须立即删除该书组的派生索引文件')
})

test('Worker AbortSignal 取消与十书规模（34,489 块约 4.66M 字符）准确度及性能回归', { timeout: 60_000 }, async t => {
  const big = makeTenBooksScaleBundle('ten-synth')
  const totalSourceChars = big.sources.reduce(
    (sum, src) => sum + src.blocks.reduce((s, b) => s + b.text.length, 0),
    0,
  )
  const totalSourceBlocks = big.sources.reduce((sum, src) => sum + src.blocks.length, 0)
  assert.equal(totalSourceBlocks, 34_489)
  assert.ok(totalSourceChars > 4_000_000, `应达到十书规模字符数，当前 ${totalSourceChars}`)

  // 1. Direct worker cancellation test via AbortSignal
  const client = new SearchClient({ ftsMode: 'memory' })
  t.after(() => client.close())
  const sourceRev = computeSourceRevision(big.sources)
  const dynRev = computeDynamicRevision(big, [])
  const rev = `${sourceRev}:${dynRev}`
  const facets = buildFacets(big, [])
  const abort = new AbortController()
  abort.abort()
  await assert.rejects(
    () =>
      client.search(
        {
          groupId: big.group.id,
          query: '人',
          scope: 'source',
          filters: {},
          options: { ignoreCase: false, zhVariant: false },
          offset: 0,
          limit: 30,
          dynamic: {
            groupId: big.group.id,
            books: big.group.books,
            chapters: big.group.chapters,
            concepts: big.group.concepts,
            notes: [],
            facets,
            revision: rev,
          },
        },
        sourceRev,
        big.sources,
        abort.signal,
      ),
    SearchAbortedError,
  )

  // 2. Full Fastify + Worker accuracy and hot-query P50/P95/max benchmark
  const app = Fastify()
  const db = new DatabaseSync(':memory:')
  const getBundle = registerReader(app, db, [big])
  registerSearch(app, getBundle, () => [])
  t.after(async () => {
    await app.close()
    db.close()
  })

  const queries = ['人', '资本', '剩余价值', '生产资料']
  const stats: string[] = []

  // Cold first request (syncs 34,489 source blocks into worker once)
  const coldStart = performance.now()
  const coldRes = await app.inject({
    method: 'POST',
    url: `/api/groups/${big.group.id}/search`,
    payload: { query: '资本', scope: 'source', limit: 30 },
  })
  const coldMs = performance.now() - coldStart
  assert.equal(coldRes.statusCode, 200)
  stats.push(`cold("资本")=${coldMs.toFixed(1)}ms`)

  for (const query of queries) {
    // Independent ground-truth literal scan across all 34,489 source blocks
    let expectedBlocks = 0
    let expectedMatches = 0
    for (const src of big.sources) {
      for (const blk of src.blocks) {
        const count = countLiteralOracle(blk.text, query)
        if (count > 0) {
          expectedBlocks++
          expectedMatches += count
        }
      }
    }

    // Warmup + 20 hot runs
    const warm = (
      await app.inject({
        method: 'POST',
        url: `/api/groups/${big.group.id}/search`,
        payload: { query, scope: 'source', limit: 30 },
      })
    ).json() as SearchResponse
    assert.equal(warm.totalBlocks, expectedBlocks, `${query} 命中段数必须与逐块字面扫描完全一致`)
    assert.equal(warm.totalMatches, expectedMatches, `${query} 命中次数必须与逐块字面扫描完全一致`)
    for (const hit of warm.items) {
      const src = big.sources.find(s => s.id === hit.sourceId)!
      const text = src.blocks[hit.blockIndex!].text
      for (const m of hit.matches) {
        assert.equal(validRange(text, m.from, m.to, m.text), true)
      }
    }

    const runs: number[] = []
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now()
      const res = await app.inject({
        method: 'POST',
        url: `/api/groups/${big.group.id}/search`,
        payload: { query, scope: 'source', limit: 30 },
      })
      const elapsed = performance.now() - t0
      assert.equal(res.statusCode, 200)
      runs.push(elapsed)
    }
    runs.sort((a, b) => a - b)
    const p50 = runs[10]
    const p95 = runs[18]
    const max = runs[19]
    stats.push(`"${query}"(${expectedBlocks}段/${expectedMatches}处): P50=${p50.toFixed(1)}ms P95=${p95.toFixed(1)}ms max=${max.toFixed(1)}ms`)
    assert.ok(p95 <= 300, `热检索 "${query}" P95=${p95.toFixed(1)}ms 超过 300ms 目标`)
  }

  t.diagnostic(`十书规模(${totalSourceBlocks}块/${totalSourceChars}字)检索实测: ${stats.join(' | ')}`)
})
