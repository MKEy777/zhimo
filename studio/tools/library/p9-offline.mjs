// Node 24. From studio: node --import tsx tools/library/p9-offline.mjs
// Counts and locations only. Book text stays in this process and is not printed.
import { readdir, readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { runLinked } from './p9-synthesis.mjs'

const studio = resolve(process.env.ZHIMO_OFFLINE_STUDIO || resolve(dirname(fileURLToPath(import.meta.url)), '../..'))
const root = dirname(studio)
const authors = ['马克思', '马克思', '维塞尔', '熊彼特', '皮凯蒂', '诺思', '兰小欢', '佩雷斯', '弗雷', '阿西莫格鲁、约翰逊']
const marker = /^<!-- (page|chapter): (\d+)(?: href: ([^>]+?))? -->[\t ]*$/gm
const correctedChapters = {
  'b02:c9:1': 14, 'b02:c26:0': 88, 'b02:c26:1': 88, 'b02:c48:0': 114, 'b08:c17:0': 23,
}
const bookLabels = {
  '序言与导言': 'b01', '资本论': 'b02', '维塞尔': 'b03', '熊彼特': 'b04', '皮凯蒂': 'b05',
  '诺思': 'b06', '置身事内': 'b07', '佩雷斯': 'b08', '技术陷阱': 'b09', 'Power and Progress': 'b10',
}
const caseSpecs = [
  { id: '价值分歧', chapters: [2, 3], books: ['b02', 'b03'], sample: 2,
    concepts: ['商品二因素与价值', '自然价值', '边际效用定律'] },
  { id: '多种资本', chapters: [4, 6], books: ['b02', 'b04', 'b05', 'b08', 'b07'], sample: 5,
    concepts: ['资本作为购买力基金', '资本收入比与两大定律', '金融资本与生产资本', '资本循环与周转'] },
  { id: '剩余价值与 r>g', chapters: [5, 8], books: ['b02', 'b05'], sample: 2,
    concepts: ['劳动力商品与剩余价值', 'r大于g分化机制'] },
  { id: '熊彼特佩雷斯', chapters: [8, 11], books: ['b04', 'b08'], sample: 2,
    concepts: ['创新蜂聚与周期', '技术革命与金融周期', '技术—经济范式'] },
  { id: '诺思置身事内', chapters: [9, 10], books: ['b06', 'b07'], sample: 2,
    concepts: ['制度作为游戏规则', '土地财政与土地金融'] },
  { id: '技术收益', chapters: [11, 12], books: ['b09', 'b10'], sample: 2,
    concepts: ['生产力便车', '劳工边际生产力与新任务', '技术方向与分配', '恩格斯停顿'] },
  { id: '资本论三卷', chapters: [2, 6, 7], books: ['b02'], sample: 3, volumes: true,
    concepts: ['商品二因素与价值', '资本循环与周转', '社会总资本再生产', '平均利润与生产价格'] },
]

const read = async path => (await readFile(path, 'utf8')).replace(/^\uFEFF/u, '').replace(/\r\n/g, '\n')
const volumeOf = chapter => chapter >= 72 ? 'b02-3' : chapter >= 41 ? 'b02-2' : 'b02-1'
const sourceOf = (bookId, chapter) => bookId === 'b02' ? volumeOf(chapter) : bookId
const exactAt = (text, offset, quote) => Number.isInteger(offset) && offset >= 0 && text.startsWith(quote, offset)
const pairKey = rows => rows.map(row => row.pair).sort().join('\n')

function unitsOf(raw) {
  const marks = [...raw.matchAll(marker)]
  return marks.map((match, index) => ({ kind: match[1], number: Number(match[2]), href: match[3] ?? '',
    body: raw.slice(match.index + match[0].length, marks[index + 1]?.index ?? raw.length) }))
}

function unitHas(book, kind, number, quote, href) {
  return book.units.some(unit => unit.kind === kind && unit.number === number &&
    (href === undefined || !href || href === unit.href) && unit.body.includes(quote))
}

function placeAnchor(book, claimId, index, anchor, chapter = anchor.chapter ?? anchor.page) {
  const kind = anchor.chapter !== undefined ? 'chapter' : 'page'
  const href = chapter === anchor[kind] ? anchor.href : undefined
  if (!anchor.quote || !unitHas(book, kind, chapter, anchor.quote, href)) return null
  return { kind, number: chapter, volume: book.id === 'b02' && kind === 'chapter' ? volumeOf(chapter) : book.id }
}

async function loadLibrary() {
  const guide = await read(join(root, '阅读顺序.md'))
  const slugs = [...guide.matchAll(/\[单书笔记\]\([^)]+\).*?\[原文\]\(work\/([^/\\]+)\/book\.md\)/g)].map(match => match[1])
  if (slugs.length !== 10 || new Set(slugs).size !== 10) throw new Error('reading-order')
  const books = new Map()
  for (const [index, slug] of slugs.entries()) {
    const id = `b${String(index + 1).padStart(2, '0')}`
    const pack = JSON.parse(await read(join(root, 'output', slug, 'pack.json')))
    const raw = await read(join(root, 'work', slug, 'book.md'))
    const claims = new Map((pack.claims ?? []).map(claim => [claim.id, claim]))
    books.set(id, { id, slug, title: pack.title, author: authors[index], raw, units: unitsOf(raw), claims, ready: pack.status === 'ready' })
  }
  const matrix = new Map()
  const matrixText = await read(join(root, 'output/cross-book/reader/_meta/章节命题对照.md'))
  for (const part of matrixText.split(/^## /m).slice(1)) {
    const number = Number(part.match(/第(\d+)章/)?.[1] ?? 0)
    if (!number) continue
    const rows = new Map()
    for (const line of part.split('\n')) {
      const labeled = line.match(/^- (.+?)[：:](.+)$/)
      if (!labeled) continue
      const bookId = bookLabels[labeled[1].replace(/（[^）]*）/g, '').replace(/\([^)]*\)/g, '').trim()]
      if (!bookId) continue
      const ids = rows.get(bookId) ?? []
      const span = labeled[2].match(/c(\d+)\s*[–—-]\s*c(\d+)/)
      if (span) for (let value = Number(span[1]); value <= Number(span[2]); value++) ids.push(`c${value}`)
      for (const id of labeled[2].matchAll(/\bc(\d+)\b/g)) ids.push(`c${id[1]}`)
      rows.set(bookId, [...new Set(ids)])
    }
    matrix.set(number, rows)
  }
  const concepts = new Map()
  const directory = join(root, 'wiki/02_Wiki/concepts')
  const files = (await readdir(directory)).filter(name => name.endsWith('.md')).sort()
  for (const file of files) {
    const text = await read(join(directory, file))
    const head = text.startsWith('---\n') ? text.slice(4, text.indexOf('\n---\n')) : ''
    const body = text.slice(text.indexOf('\n---\n') + 5)
    const slugsIn = [...head.matchAll(/book:\s*"([^"]+)"/g)].map(match => match[1])
    const quotes = [...body.matchAll(/\*\*Verbatim\*\*[^\n:]*:\s*(.+)/g)].map(match =>
      match[1].trim().replace(/^[`"“「]+|[`"”」]+$/g, '').trim())
    concepts.set(file.slice(0, -3), { file, wiki: head.includes('type: wiki-concept'), slugs: slugsIn, quotes,
      bookIds: slugsIn.map(slug => [...books.values()].find(book => book.slug === slug)?.id).filter(Boolean) })
  }
  return { books, matrix, concepts }
}

function anchorStats(library, problems) {
  let claims = 0, anchors = 0, inBook = 0, atDeclared = 0, corrected = 0, unplaced = 0
  const correctedIds = []
  for (const book of library.books.values()) {
    if (!book.ready) problems.push({ code: 'pack-not-ready', id: book.id })
    for (const claim of book.claims.values()) {
      claims++
      claim.anchors?.forEach((anchor, index) => {
        anchors++
        const key = `${book.id}:${claim.id}:${index}`
        const inside = Boolean(anchor.quote && book.raw.includes(anchor.quote))
        if (inside) inBook++
        const declared = placeAnchor(book, claim.id, index, anchor)
        if (declared) { atDeclared++; return }
        const moved = correctedChapters[key]
        const relocated = moved ? placeAnchor(book, claim.id, index, anchor, moved) : null
        if (relocated) { corrected++; correctedIds.push(key); return }
        unplaced++
        problems.push({ code: 'anchor-unplaced', id: key })
      })
    }
  }
  if (claims !== 277) problems.push({ code: 'claim-count', claims })
  if (anchors !== 597) problems.push({ code: 'anchor-count', anchors })
  if (inBook !== anchors) problems.push({ code: 'anchor-not-in-book', inBook, anchors })
  return { claims, anchors, inBook, atDeclared, corrected, unplaced, correctedIds }
}

function conceptStats(library, problems) {
  const pages = [...library.concepts.values()]
  if (pages.length !== 66) problems.push({ code: 'concept-count', conceptPages: pages.length })
  let verbatimInSource = 0
  for (const page of pages) {
    if (!page.wiki) problems.push({ code: 'concept-type', id: page.file })
    if (!page.quotes.length || !page.bookIds.length) {
      problems.push({ code: 'concept-source', id: page.file })
      continue
    }
    const located = page.quotes.every(quote => page.bookIds.some(id => library.books.get(id).raw.includes(quote)))
    if (!located) problems.push({ code: 'concept-verbatim', id: page.file })
    else verbatimInSource++
  }
  return { conceptPages: pages.length, verbatimInSource }
}

function consider(book, claim, outsiders, prefixes) {
  for (const [index, anchor] of (claim.anchors ?? []).entries()) {
    if (!anchor.quote || anchor.quote.length < 8 || anchor.quote.length > 100) continue
    const place = placeAnchor(book, claim.id, index, anchor)
    if (!place) continue
    if (outsiders.some(other => other.raw.includes(anchor.quote))) continue
    const prefix = anchor.quote.slice(0, 79)
    if (prefixes.has(prefix)) continue
    const at = book.units.find(unit => unit.kind === place.kind && unit.number === place.number && unit.body.includes(anchor.quote))
    if (!at) continue
    const offset = at.body.indexOf(anchor.quote)
    if (!exactAt(at.body, offset, anchor.quote) || exactAt(at.body, offset + 1, anchor.quote)) continue
    return { index, quote: anchor.quote, place, voice: claim.voice, speaker: claim.speaker, proposition: claim.proposition }
  }
  return null
}

function listed(library, chapter, bookId) {
  return library.matrix.get(chapter)?.get(bookId) ?? []
}

function pickSamples(library, problems) {
  const prefixes = new Set()
  const used = new Set()
  const samples = []
  for (const spec of caseSpecs) {
    const picks = []
    const take = (bookId, chapter, claimId) => {
      const key = `${bookId}:${claimId}`
      if (used.has(key)) return null
      const book = library.books.get(bookId)
      const claim = book?.claims.get(claimId)
      if (!claim) return null
      const outsiders = spec.volumes ? [] : spec.books.filter(id => id !== bookId).map(id => library.books.get(id))
      const found = consider(book, claim, outsiders, prefixes)
      if (!found) return null
      if (spec.volumes && found.place.volume !== sourceOf('b02', found.place.number)) return null
      return { caseId: spec.id, bookId, claimId, chapter, ...found, sourceId: found.place.volume }
    }
    const first = (bookId, chapters, volume) => {
      for (const chapter of chapters) for (const claimId of listed(library, chapter, bookId)) {
        const option = take(bookId, chapter, claimId)
        if (option && (!volume || option.sourceId === volume)) return option
      }
      return null
    }
    if (spec.volumes) {
      for (const volume of ['b02-1', 'b02-2', 'b02-3']) {
        const chosen = first('b02', spec.chapters, volume)
        if (!chosen) problems.push({ code: 'sample-missing', case: spec.id, source: volume })
        else { picks.push(chosen); used.add(`b02:${chosen.claimId}`); prefixes.add(chosen.quote.slice(0, 79)) }
      }
    } else {
      spec.books.slice(0, spec.sample).forEach((bookId, index) => {
        const chosen = first(bookId, index % 2 ? [...spec.chapters].reverse() : spec.chapters)
        if (!chosen) problems.push({ code: 'sample-missing', case: spec.id, id: bookId })
        else { picks.push(chosen); used.add(`${bookId}:${chosen.claimId}`); prefixes.add(chosen.quote.slice(0, 79)) }
      })
    }
    samples.push({ spec, picks })
  }
  return samples
}

function caseCoverage(library, samples, problems) {
  return samples.map(({ spec, picks }) => {
    const keys = new Set()
    let covered = 0
    for (const chapter of spec.chapters) for (const bookId of spec.books) for (const claimId of listed(library, chapter, bookId)) {
      const key = `${bookId}:${claimId}`
      if (keys.has(key)) continue
      keys.add(key)
      const book = library.books.get(bookId)
      const claim = book?.claims.get(claimId)
      const inside = claim?.anchors?.some(anchor => anchor.quote && book.raw.includes(anchor.quote))
      if (!claim || !inside) problems.push({ code: 'case-claim-uncovered', case: spec.id, id: key })
      else covered++
    }
    let conceptPages = 0
    let conceptMismatchRejected = 0
    for (const name of spec.concepts) {
      const page = library.concepts.get(name)
      if (!page) { problems.push({ code: 'case-concept-missing', case: spec.id, id: name }); continue }
      conceptPages++
      const outsider = [...library.books.values()].find(book => !page.bookIds.includes(book.id))
      const discriminated = page.quotes.some(quote => page.bookIds.some(id => library.books.get(id).raw.includes(quote)) &&
        outsider && !outsider.raw.includes(quote))
      if (!discriminated) problems.push({ code: 'concept-mismatch-not-rejected', case: spec.id, id: name })
      else conceptMismatchRejected++
    }
    const chapters = [...new Set(picks.map(pick => pick.chapter))]
    const books = [...new Set(picks.map(pick => pick.bookId))]
    const sources = [...new Set(picks.map(pick => pick.sourceId))]
    if (chapters.length < 2) problems.push({ code: 'sample-not-cross-chapter', case: spec.id })
    if (spec.volumes && sources.length !== 3) problems.push({ code: 'sample-volumes', case: spec.id, sources: sources.length })
    if (!spec.volumes && books.length < Math.min(2, spec.sample)) problems.push({ code: 'sample-books', case: spec.id })
    let wrongBookRejected = 0
    let wrongChapterRejected = 0
    let wrongOffsetRejected = 0
    let wrongVolumeRejected = 0
    for (const pick of picks) {
      const book = library.books.get(pick.bookId)
      const elsewhere = spec.books.filter(id => id !== pick.bookId).filter(id => book && library.books.get(id).raw.includes(pick.quote))
      if (!elsewhere.length && !spec.volumes) wrongBookRejected++
      else if (!spec.volumes) problems.push({ code: 'quote-also-in-other-book', case: spec.id, id: `${pick.bookId}:${pick.claimId}` })
      const other = book.units.find(unit => unit.kind === pick.place.kind && unit.number !== pick.place.number && !unit.body.includes(pick.quote))
      if (other && !unitHas(book, pick.place.kind, other.number, pick.quote)) wrongChapterRejected++
      const body = book.units.find(unit => unit.kind === pick.place.kind && unit.number === pick.place.number && unit.body.includes(pick.quote)).body
      const offset = body.indexOf(pick.quote)
      if (exactAt(body, offset, pick.quote) && !exactAt(body, offset + 1, pick.quote)) wrongOffsetRejected++
      if (spec.volumes) wrongVolumeRejected += ['b02-1', 'b02-2', 'b02-3'].filter(id => id !== pick.sourceId && id !== sourceOf('b02', pick.place.number)).length
    }
    if (!spec.volumes && wrongBookRejected !== picks.length) problems.push({ code: 'wrong-book', case: spec.id })
    if (wrongChapterRejected !== picks.length || wrongOffsetRejected !== picks.length) problems.push({ code: 'wrong-place', case: spec.id })
    if (spec.volumes && wrongVolumeRejected !== picks.length * 2) problems.push({ code: 'wrong-volume', case: spec.id, wrongVolumeRejected })
    return { id: spec.id, chapters: spec.chapters, books: spec.books, matrixClaims: keys.size, covered,
      conceptPages, conceptMismatchRejected, sample: picks.map(pick => ({ bookId: pick.bookId, claimId: pick.claimId, chapter: pick.chapter,
        sourceChapter: pick.place.number, sourceId: pick.sourceId })), sampleChapters: chapters, sampleBooks: books, sampleSources: sources,
      wrongBookRejected, wrongChapterRejected, wrongOffsetRejected, wrongVolumeRejected }
  })
}

function buildPrepared(library, picks, topicFor) {
  const blocks = new Map()
  const citations = new Map()
  const byClaim = new Map()
  const claims = []
  const concepts = []
  const index = new Map()
  for (const pick of picks) {
    const list = blocks.get(pick.sourceId) ?? []
    const block = list.length
    const unit = library.books.get(pick.bookId).units.find(row => row.kind === pick.place.kind &&
      row.number === pick.place.number && row.body.includes(pick.quote))
    list.push({ text: unit.body })
    blocks.set(pick.sourceId, list)
    const citeId = `cite-${pick.bookId}-${pick.claimId}-${pick.index}`
    const claimId = `${pick.bookId}:${pick.claimId}`
    citations.set(citeId, { id: citeId, bookId: pick.bookId, label: `${pick.place.kind}-${pick.place.number}`,
      quote: pick.quote, sourceId: pick.sourceId, block, offset: unit.body.indexOf(pick.quote) })
    const voice = pick.voice === 'reported' || pick.voice === 'gloss' ? pick.voice : 'author'
    claims.push({ id: claimId, bookId: pick.bookId, topic: topicFor(pick), proposition: pick.proposition, premises: [],
      argument: pick.proposition, scope: '本机对照', voice, speaker: voice === 'reported' ? (pick.speaker || '原书') : undefined,
      citations: [citeId], sourceUnitIds: ['p9'], core: true })
    concepts.push({ id: `sense-${claimId}`, title: topicFor(pick), aliases: [], bookId: pick.bookId,
      definition: '本机对照词义', citations: [citeId], links: [] })
    byClaim.set(claimId, { bookId: pick.bookId, chapter: pick.chapter, caseId: pick.caseId, sourceId: pick.sourceId })
    index.set(pick.quote, { caseId: pick.caseId, bookId: pick.bookId, sourceId: pick.sourceId, chapter: pick.chapter, claimId, quote: pick.quote })
  }
  const bookIds = [...new Set(picks.map(pick => pick.bookId))]
  const readingBooks = bookIds.map(id => library.books.get(id)).map(book => ({ id: book.id, title: book.title, author: book.author }))
  const sources = [...blocks].map(([id, rows]) => ({ id, bookId: id.startsWith('b02-') ? 'b02' : id, title: id, blocks: rows }))
  const reading = { books: readingBooks, sources, packs: [], coverage: { books: [], gaps: [], incomplete: false } }
  const outline = { title: '本机离线对照', question: '核对两侧原句能否并成同一判断',
    books: readingBooks.map(book => ({ bookId: book.id, role: '主读', title: book.title, author: book.author,
      sourceIds: sources.filter(source => source.bookId === book.id).map(source => source.id) })),
    sections: [{ title: '对照', question: '两侧原文是否指向同一对象' }] }
  const knowledge = { claims, concepts, citations, gaps: [], dependencies: [] }
  const contains = (bookId, quote) => library.books.get(bookId)?.raw.includes(quote) === true
  return { claims, concepts, reading, outline, index, contains, knowledge, byClaim }
}

function expectShape(result, picks, problems, label) {
  const expected = new Map()
  for (const pick of picks) expected.set(pick.caseId, (expected.get(pick.caseId) ?? 0) + 1)
  const seen = new Map()
  if (result.gaps !== 0) problems.push({ code: 'positive-gaps', run: label, gaps: result.gaps })
  if (result.checked !== picks.length) problems.push({ code: 'positive-checked', run: label, checked: result.checked, claims: picks.length })
  if (result.fetchCalls !== 0) problems.push({ code: 'outbound', run: label, fetchCalls: result.fetchCalls })
  for (const finding of result.findings) {
    seen.set(finding.caseId, (seen.get(finding.caseId) ?? 0) + 1)
    const other = picks.find(pick => `${pick.bookId}:${pick.claimId}` === finding.right)
    if (!finding.bilateral || !other || other.caseId !== finding.caseId) problems.push({ code: 'finding-evidence', run: label, pair: finding.pair })
    if (finding.caseId === '资本论三卷') {
      if (finding.leftBook !== finding.rightBook || finding.leftSource === finding.rightSource) problems.push({ code: 'volume-link', pair: finding.pair })
    } else if (finding.leftBook === finding.rightBook) problems.push({ code: 'cross-book-link', pair: finding.pair })
  }
  for (const [caseId, count] of expected) {
    const edges = count < 2 ? 0 : count - 1
    if ((seen.get(caseId) ?? 0) !== edges) problems.push({ code: 'case-links', run: label, case: caseId, findings: seen.get(caseId) ?? 0, edges })
    const linked = result.findings.filter(row => row.caseId === caseId)
    if (!linked.some(row => row.leftChapter !== row.rightChapter)) problems.push({ code: 'link-not-cross-chapter', run: label, case: caseId })
  }
}

// Replay every claim against its original paragraph. The saved chapter matrix
// supplies the deterministic grouping fixture, never a model quality score.
async function replayMatrix(library, problems) {
  const picks = []
  for (const book of library.books.values()) {
    for (const claim of book.claims.values()) {
      const chapter = [...library.matrix.keys()].find(n => listed(library, n, book.id).includes(claim.id))
      const anchor = claim.anchors?.[0]
      const key = book.id + ':' + claim.id + ':0'
      const place = anchor && placeAnchor(book, claim.id, 0, anchor, correctedChapters[key])
      if (!place) {
        problems.push({ code: 'missing-replay-anchor', id: key })
        continue
      }
      picks.push({ ...claim, chapter, bookId: book.id, claimId: claim.id, caseId: '章节' + (chapter ?? book.id),
        index: 0, place, sourceId: place.volume, quote: anchor.quote })
    }
  }
  const prepared = buildPrepared(library, picks, pick => pick.caseId)
  prepared.concepts = []
  const result = await runLinked(prepared, { matrix: true, trackNames: false })
  const replay = { checked: result.checked, gaps: result.gaps, fetchCalls: result.fetchCalls,
    localRequests: result.localRequests, invalid: result.findings.filter(row => !row.bilateral).length }
  if (replay.checked !== 277 || replay.gaps || replay.fetchCalls || replay.invalid) problems.push({ code: 'matrix-replay', ...replay })
  return replay
}

export async function auditP9() {
  const problems = []
  const library = await loadLibrary()
  const anchors = anchorStats(library, problems)
  const concepts = conceptStats(library, problems)
  const replay = await replayMatrix(library, problems)
  const samples = pickSamples(library, problems)
  const cases = caseCoverage(library, samples, problems)
  const picks = samples.flatMap(row => row.picks)
  const hiddenTopic = () => '未命名'
  const revealedTopic = pick => pick.caseId
  let synthesis = { localRequests: 0, fetchCalls: 0, findings: 0, gaps: 0, checked: 0, linkedConcepts: 0,
    pairsMatchAcrossOrder: false, pairsMatchWhenNamesHidden: false, hiddenLeaks: [], operations: [] }
  const negatives = {}
  if (picks.length) {
    try {
      const forward = await runLinked(buildPrepared(library, picks, hiddenTopic), { trackNames: true })
      const reversed = await runLinked(buildPrepared(library, [...picks].reverse(), hiddenTopic), { trackNames: true })
      const revealed = await runLinked(buildPrepared(library, picks, revealedTopic), { trackNames: false })
      expectShape(forward, picks, problems, 'hidden')
      expectShape(reversed, picks, problems, 'reversed')
      const sameOrder = pairKey(forward.findings) === pairKey(reversed.findings)
      const sameNames = pairKey(forward.findings) === pairKey(revealed.findings)
      if (!sameOrder) problems.push({ code: 'order-changed-pairs' })
      if (!sameNames) problems.push({ code: 'names-changed-pairs' })
      if (forward.hiddenLeaks.length || reversed.hiddenLeaks.length) problems.push({ code: 'hidden-name-leak', names: [...new Set([...forward.hiddenLeaks, ...reversed.hiddenLeaks])] })
      synthesis = { localRequests: forward.localRequests + reversed.localRequests + revealed.localRequests,
        fetchCalls: forward.fetchCalls + reversed.fetchCalls + revealed.fetchCalls, findings: forward.findings.length,
        gaps: forward.gaps, checked: forward.checked, linkedConcepts: forward.linkedConcepts,
        pairsMatchAcrossOrder: sameOrder, pairsMatchWhenNamesHidden: sameNames, hiddenLeaks: forward.hiddenLeaks,
        operations: forward.operations }
    } catch (error) {
      problems.push({ code: 'synthesis-failed', name: error?.name ?? 'Error' })
    }
    const cross = picks.filter(pick => pick.caseId === '价值分歧')
    const extra = samples.flatMap(row => row.picks).find(pick => pick.bookId === 'b02' && pick.caseId !== '价值分歧')
    const faults = {
      'bad-index': cross.slice(0, 2), premise: cross.slice(0, 2), marker: cross.slice(0, 2), omit: cross.slice(0, 2),
      'reject-audit': cross.slice(0, 2), 'same-book': extra ? [cross.find(pick => pick.bookId === 'b02'), { ...extra, caseId: '价值分歧' }, cross.find(pick => pick.bookId === 'b03')].filter(Boolean) : [],
    }
    for (const [fault, rows] of Object.entries(faults)) {
      if (rows.length < 2) { problems.push({ code: 'fault-sample', fault }); continue }
      try {
        const result = await runLinked(buildPrepared(library, rows, hiddenTopic), { fault, trackNames: false })
        negatives[fault] = { findings: result.findings.length, gaps: result.gaps, fetchCalls: result.fetchCalls }
        if (result.findings.length !== 0 || result.gaps < 1 || result.fetchCalls !== 0) problems.push({ code: 'fault-not-rejected', fault, findings: result.findings.length, gaps: result.gaps })
      } catch (error) {
        problems.push({ code: 'fault-failed', fault, name: error?.name ?? 'Error' })
      }
    }
  }
  return { ok: problems.length === 0, node: process.version, ...anchors, ...concepts, replay, cases, synthesis, negatives, problems }
}

const invoked = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (invoked) {
  const report = await auditP9()
  console.log(JSON.stringify(report, null, 2))
  if (!report.ok) process.exitCode = 1
}
