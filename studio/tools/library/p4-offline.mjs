// Node 24. Run from Studio with node --import tsx tools/library/p4-offline.mjs [bundle.json | library-directory].
// Only aggregate measurements and opaque locations leave this process. Checkpoints live in memory.
import { createHash } from 'node:crypto'
import { readFile, readdir, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { InvalidReply } from '../../server/composition/schema.ts'
import { clip as clipLexicalCard } from '../../server/editor/support.ts'
import { extractKnowledge } from '../../server/knowledge/index.ts'
import { validateReferences } from '../../server/library/index.ts'
import { UnitExhausted } from '../../server/research/contract.ts'
import { readBooks } from '../../server/research/index.ts'
import { partition } from '../../server/research/passages.ts'

// The release runner loads the implementation from the extracted source ZIP.
// Old local work products stay outside that directory and are only read here.
const studio = resolve(process.env.ZHIMO_OFFLINE_STUDIO || resolve(dirname(fileURLToPath(import.meta.url)), '../..'))
const root = dirname(studio)
const expectedBooks = Array.from({ length: 10 }, (_, i) => `b${String(i + 1).padStart(2, '0')}`)
const expectedSources = expectedBooks.flatMap(id => id === 'b02' ? ['b02-1', 'b02-2', 'b02-3'] : [id])
const marker = /^<!-- (page|chapter): (\d+)(?: href: ([^>]+?))? -->[\t ]*$/gm
const interruptions = new Error('controlled interruption')
const cleanId = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_:-]{0,180}$/i.test(value) ? value : 'invalid-id'
const mapId = rows => new Map(rows.map(row => [row.id, row]))
const sum = nums => nums.reduce((a, b) => a + b, 0)
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const location = item => `${cleanId(item.sourceId)}:${item.block}:${item.offset}`
const anchorKey = item => JSON.stringify([item.sourceId, item.block, item.offset, item.quote])
const claimKey = item => JSON.stringify([item.topic, item.proposition, item.voice])
const clip = (value, max) => String(value ?? '').trim().slice(0, max).replace(/[\uD800-\uDBFF]$/u, '')
const normalize = value => value.replace(/^\uFEFF/u, '').replace(/\r\n/g, '\n')

class AuditError extends Error {}
function need(condition, code) { if (!condition) throw new AuditError(code) }

async function text(path, label) {
  try { return normalize(await readFile(path, 'utf8')) }
  catch (error) { throw new AuditError(`${label}: ${error.code === 'ENOENT' ? 'missing file' : 'cannot read file'}`) }
}

async function json(path, label) {
  const data = await text(path, label)
  try { return JSON.parse(data) }
  catch { throw new AuditError(`${label}: invalid JSON`) }
}

function issueLog() {
  const result = {}
  return {
    result,
    add(code, where) {
      result[code] ??= { count: 0, locations: [] }
      result[code].count++
      if (result[code].locations.length < 12) result[code].locations.push(where)
    },
  }
}

async function loadBundle(path, label, legacyGroup = false) {
  let input
  try { input = (await stat(path)).isDirectory() ? join(path, 'legacy.json') : path }
  catch { throw new AuditError(`${label}: path missing or inaccessible`) }
  const payload = await json(input, `${label} bundle`)
  const bundles = Array.isArray(payload) ? payload : [payload]
  const named = bundles.find(item => item?.group?.id === 'economics')
  const bundle = legacyGroup ? named : bundles.length === 1 ? bundles[0] : named
  need(bundle?.group && Array.isArray(bundle.sources) && Array.isArray(bundle.group.books) &&
    Array.isArray(bundle.group.concepts) && Array.isArray(bundle.group.chapters) && bundle.group.citations,
  `${label}: expected a ReadingBundle or an array containing the economics group`)
  return bundle
}

function contentLines(text) {
  return text.replace(marker, '').split('\n').map(line => line.trim()).filter(Boolean)
}

function unitsOf(raw) {
  const marks = [...raw.matchAll(marker)]
  return marks.map((match, i) => ({ kind: match[1], number: Number(match[2]), href: match[3],
    body: raw.slice(match.index + match[0].length, marks[i + 1]?.index) }))
}

async function loadCorpus(bundle) {
  // Follow the same ten primary links as the legacy exporter. Do not start or rerun that exporter.
  const guide = await text(join(root, '阅读顺序.md'), 'ten-book reading manifest')
  const slugs = [...guide.matchAll(/\[单书笔记\]\([^)]+\).*?\[原文\]\(work\/([^/\\]+)\/book\.md\).*?（读本 (.+?)）/g)].map(match => match[1])
  need(slugs.length === 10 && new Set(slugs).size === 10 && slugs.every(slug => !['.', '..'].includes(slug)),
    'ten-book reading manifest: expected ten distinct original links')
  const issues = issueLog()
  const refs = new Map(Object.entries(bundle.group.citations))
  const originalSources = mapId(bundle.sources)
  const exact = new Set([...refs.values()].filter(cite => isExact(originalSources, cite)).map(cite => cite.id))
  const books = []
  for (const [index, slug] of slugs.entries()) {
    const id = expectedBooks[index]
    const directory = join(root, 'work', slug)
    const [pack, raw, manifest] = await Promise.all([
      json(join(root, 'output', slug, 'pack.json'), `${id} pack.json`), text(join(directory, 'book.md'), `${id} book.md`),
      json(join(directory, 'chunks.json'), `${id} chunks.json`),
    ])
    need(pack.status === 'ready' && Array.isArray(pack.claims) && pack.claims.length, `${id} pack.json: expected a ready pack with claims`)
    need(Array.isArray(manifest) && manifest.length, `${id} chunks.json: no segment records`)
    const chunks = await readdir(join(directory, 'chunks')).catch(() => { throw new AuditError(`${id} chunks/: missing or inaccessible`) })
    const listed = new Set()
    const blocks = await Promise.all(manifest.map(async (item, i) => {
      const position = `${id}:chunk-${i + 1}`
      need(typeof item.file === 'string' && /^chunks\/\d+\.md$/.test(item.file) && !listed.has(item.file), `${position}: invalid or duplicate chunk path`)
      listed.add(item.file)
      const block = await text(join(directory, item.file), position)
      if ([...block].length !== item.chars) issues.add('legacyChunkLengthMismatch', position)
      return block
    }))
    for (const name of chunks) if (/^\d+\.md$/.test(name) && !listed.has(`chunks/${name}`)) issues.add('unlistedLegacyChunk', `${id}:${name}`)
    const rawLines = contentLines(raw)
    const chunkLines = blocks.flatMap(contentLines)
    const diff = rawLines.findIndex((line, i) => line !== chunkLines[i])
    if (diff !== -1 || rawLines.length !== chunkLines.length) issues.add('legacyChunkContentDiffers', `${id}:normalized-line-${(diff < 0 ? rawLines.length : diff) + 1}`)
    const units = unitsOf(raw)
    const anchors = []
    for (const claim of pack.claims) {
      const claimId = cleanId(claim.id)
      if (!claim.anchors?.length) issues.add('claimWithoutAnchor', `${id}:${claimId}`)
      for (const [i, anchor] of (claim.anchors ?? []).entries()) {
        const key = `${id}:${claimId}:${i}`
        const records = [...refs].filter(([ref]) => ref === key || ref.startsWith(`${key}:`))
          .map(([, cite]) => cite).filter(cite => cite.bookId === id && cite.quote === anchor.quote && exact.has(cite.id))
        const kind = anchor.chapter !== undefined ? 'chapter' : 'page'
        const inOriginal = Boolean(anchor.quote && raw.includes(anchor.quote))
        const atDeclared = Boolean(anchor.quote && units.some(unit => unit.kind === kind && unit.number === anchor[kind] &&
          (!anchor.href || anchor.href === unit.href) && unit.body.includes(anchor.quote)))
        if (!anchor.quote?.trim() || anchor.quote.length > 100) issues.add('legacyAnchorOutsideShortQuoteLimit', key)
        if (!inOriginal) issues.add('legacyAnchorAbsentFromRawMarkdown', key)
        if (!atDeclared) issues.add('legacyAnchorNotVerbatimAtDeclaredMarkdownLocation', `${key}:${kind}-${Number(anchor[kind]) || 0}`)
        if (!records.length) issues.add('legacyAnchorWithoutExactImportedJump', key)
        anchors.push({ key, claim, records, inOriginal, atDeclared })
      }
    }
    books.push({ id, anchors, claims: pack.claims, chunks: blocks.length, rawLines: rawLines.length, chunkLines: chunkLines.length })
  }
  return { books, issues: issues.result }
}

function inputsFor(bundle, corpus) {
  const entries = new Map()
  const sources = mapId(bundle.sources)
  const books = new Map(bundle.group.books.map(book => [book.id, book.id === 'b02' ? 'b02-1' : book.id]))
  const concepts = bundle.group.concepts.map(term => ({ ...term, replayBookId: books.get(term.bookId) }))
  const conceptsByRef = new Map()
  for (const concept of concepts) for (const id of concept.citations) {
    const cite = bundle.group.citations[id]
    if (!cite || cite.quote.length > 100 || !isExact(sources, cite)) continue
    const key = anchorKey(cite)
    const owners = conceptsByRef.get(key) ?? []
    owners.push(concept)
    conceptsByRef.set(key, owners)
  }
  function add(cite, item) {
    const key = `${cite.sourceId}:${cite.block}`
    const rows = entries.get(key) ?? []
    rows.push({ cite, item, terms: conceptsByRef.get(anchorKey(cite)) ?? [] })
    entries.set(key, rows)
  }
  for (const book of corpus.books) for (const { claim, records } of book.anchors) {
    const item = { topic: clip(claim.topic, 100), proposition: clip(claim.proposition, 280),
      premises: claim.premises.map(value => clip(value, 280)).filter(Boolean).slice(0, 5),
      argument: clip(claim.argument, 280) || clip(claim.proposition, 280), scope: clip(claim.scope, 280),
      counter: clip(claim.counter, 280) || undefined, voice: claim.voice,
      speaker: claim.voice === 'reported' ? clip(claim.speaker, 280) || '旧稿转述者尚未细分' : undefined, core: true }
    for (const cite of records) if (cite.quote.length <= 100) add(cite, item)
  }
  for (const concept of concepts) for (const id of concept.citations) {
    const cite = bundle.group.citations[id]
    if (!cite || cite.quote.length > 100 || !isExact(sources, cite)) continue
    const item = { topic: clip(concept.title, 100), proposition: clip(concept.definition, 280),
      premises: [], argument: clip(concept.definition, 280), scope: '旧版词义的原文用例', voice: 'gloss', core: false }
    add(cite, item)
  }
  const ordered = new Map(bundle.sources.map(source => [source.id, []]))
  for (const rows of entries.values()) for (const row of rows) if (row.item.core) ordered.get(row.cite.sourceId).push(row.cite)
  return { entries, ordered, sources, concepts }
}

function replayReply(payload, offers) {
  const available = payload.passages.flatMap(row => (offers.entries.get(`${row.sourceId}:${row.block}`) ?? [])
    .filter(({ cite }) => row.from <= cite.offset && cite.offset + cite.quote.length <= row.to))
  const claims = []
  const terms = []
  const added = new Set()
  const known = new Map()
  for (const { cite, item, terms: supportedTerms } of available.sort((a, b) => Number(b.item.core) - Number(a.item.core))) {
    const key = claimKey(item)
    let index = known.get(key)
    if (index === undefined) {
      // Keep the adapter within a small reply. Real coverage of the old set is reported below.
      if (claims.length >= 5) continue
      index = claims.length
      known.set(key, index)
      claims.push({ ...item, anchors: [] })
    }
    const refs = claims[index].anchors
    const quote = { sourceId: cite.sourceId, block: cite.block, offset: cite.offset, quote: cite.quote }
    if (!refs.some(ref => anchorKey(ref) === anchorKey(quote)) && refs.length < 4) refs.push(quote)
    if (!refs.some(ref => anchorKey(ref) === anchorKey(quote))) continue
    for (const term of supportedTerms) if (terms.length < 5 && !added.has(term.id)) {
      added.add(term.id)
      terms.push({ title: clip(term.title, 100), definition: clip(term.definition, 280),
        aliases: term.aliases.map(alias => clip(alias, 100)).filter(Boolean).slice(0, 5), claim: index + 1 })
    }
  }
  return { summary: '离线适配仅复用此区间已经定位的旧知识条目。', claims, terms,
    focus: payload.focus ? undefined : { block: payload.passages[0].block, question: '离线复查同一物理稿中的既有锚点。' } }
}

function runtime(ctx, offers, mode = {}) {
  const cache = new Map()
  const observed = { requests: 0, replayed: 0, invalidReplies: 0, searchCalls: 0, openedTools: 0, requestsByBook: {} }
  const signal = new AbortController().signal
  const run = {
    ctx, signal, coverage() {},
    async unit(spec, execute) {
      if (cache.has(spec.id)) {
        observed.replayed++
        return structuredClone(cache.get(spec.id))
      }
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          const result = await execute({ ...ctx, complete: async (system, prompt, legacyId, tools) => {
            need(legacyId === undefined && system.length + prompt.length <= ctx.maxInputChars, 'replay: model call outside expected bounds')
            observed.requests++
            observed.requestsByBook[spec.bookId] = (observed.requestsByBook[spec.bookId] ?? 0) + 1
            const input = JSON.parse(prompt)
            if (mode.interrupt && spec.id === 'read-pass-b10-0-0') throw interruptions
            if ((mode.split && spec.id === 'read-pass-b02-1-0-0') ||
                (mode.badBook === spec.bookId && spec.role === 'researcher')) return '{"summary":'
            if (Array.isArray(input.passages)) {
              for (const row of input.passages) {
                const original = offers.sources.get(row.sourceId)?.blocks[row.block]?.text
                need(Number.isSafeInteger(row.from) && Number.isSafeInteger(row.to) && row.from >= 0 && row.to > row.from &&
                  row.to <= original?.length && original.slice(row.from, row.to) === row.text, 'replay: request contains an invalid original interval')
              }
              if (spec.role === 'rereader') {
                const first = input.passages[0]
                const anchors = offers.ordered.get(first.sourceId)
                const target = anchors?.find(cite => cite.block >= first.block) ?? anchors?.[0]
                const tool = tools?.find(tool => tool.name === 'read_passage')
                if (target && tool) {
                  const reply = await tool.execute('offline-local', { sourceId: target.sourceId, block: target.block, offset: target.offset }, signal)
                  const result = JSON.parse(reply.content[0].text)
                  if (typeof result.text === 'string') {
                    input.passages.push(result)
                    observed.openedTools++
                  }
                }
                const search = tools?.find(tool => tool.name === 'search_source')
                if (target && search) {
                  await search.execute('offline-local-search', { sourceId: target.sourceId, query: target.quote }, signal)
                  observed.searchCalls++
                }
              }
              return JSON.stringify(replayReply(input, offers))
            }
            if (input.operation === 'choose_rereads') return JSON.stringify({ blocks: input.choices.slice(0, 2).map(row => row.block) })
            if (input.operation === 'lexicon') return JSON.stringify({ concepts: input.entries.flatMap(({ seed }) => seed ? [{
              seedId: seed.id, title: seed.title, aliases: seed.aliases, definition: seed.definition,
              example: '离线回放仅转交已有词义。', distinction: '这一轮只检查出处链。', refs: seed.refs,
            }] : []) })
            if (spec.id.startsWith('read-guide-')) return JSON.stringify({ thesis: '复用本地旧知识包。', overview: '离线运行核对区间与锚点。',
              argumentSpine: ['通读区间校验', '定向复读区间校验'], notes: Array.from({ length: 6 }, () => ({
                text: '本项仅验证导读接口。', refs: input.evidence.slice(0, 1).map(row => row.ref),
              })) })
            need(spec.id.startsWith('read-merge-'), 'replay: unexpected research model operation')
            return JSON.stringify({ summary: '把这组已有的研读记录传入下一层归纳。', refs: [] })
          } }, attempt)
          cache.set(spec.id, JSON.parse(JSON.stringify(result)))
          return structuredClone(cache.get(spec.id))
        } catch (error) {
          if (!(error instanceof InvalidReply)) throw error
          observed.invalidReplies++
        }
      }
      throw new UnitExhausted('offline fixture exhausted')
    },
  }
  return { run, cache, observed }
}

function verifyIntervals(reading, cache) {
  const read = new Map(), reread = new Map()
  const index = mapId(reading.sources)
  for (const [id, result] of cache) for (const span of result?.exposed ?? []) {
    const original = index.get(span.sourceId)?.blocks[span.block]?.text
    need(original && span.from >= 0 && span.to > span.from && span.to <= original.length, `${cleanId(id)}: invalid exposed interval`)
    for (const ledger of id.startsWith('read-reread-') ? [read, reread] : [read]) {
      const key = `${span.sourceId}:${span.block}`
      const ranges = ledger.get(key) ?? []
      ranges.push(span)
      ledger.set(key, ranges)
    }
  }
  function union(ranges, length, where) {
    let end = 0, count = 0
    for (const span of ranges.sort((a, b) => a.from - b.from)) {
      need(span.to <= length, `${where}: range exceeds original`)
      count += Math.max(0, span.to - Math.max(span.from, end))
      end = Math.max(end, span.to)
    }
    return count
  }
  const docs = reading.sources.map(source => {
    const { flags } = partition(source, 6800)
    let total = 0, reached = 0, revisited = 0, excluded = 0
    for (const [i, block] of source.blocks.entries()) {
      const key = `${source.id}:${i}`
      const length = block.text.length
      const readChars = union(read.get(key) ?? [], length, key)
      const rereadChars = union(reread.get(key) ?? [], length, key)
      need(readChars === (flags[i] ? length : 0), `${key}: substantive interval missing or excluded interval exposed`)
      need(rereadChars <= readChars, `${key}: reread outside exposure`)
      total += length
      reached += readChars
      revisited += rereadChars
      if (!flags[i]) excluded += length
    }
    return { sourceId: source.id, bookId: source.bookId, blocks: source.blocks.length,
      utf16: total, reached, reread: revisited, excluded }
  })
  for (const coverage of reading.coverage.books) {
    const members = docs.filter(doc => doc.bookId === coverage.bookId)
    need(coverage.read === sum(members.map(doc => doc.reached)) && coverage.read === coverage.total &&
      coverage.reread === sum(members.map(doc => doc.reread)) && coverage.excluded === sum(members.map(doc => doc.excluded)),
    `${cleanId(coverage.bookId)}: persisted coverage differs from independent union`)
  }
  return docs
}

async function replay(bundle, corpus) {
  const offers = inputsFor(bundle, corpus)
  const question = '在本机复跑十书的出处、区间、重试与重放。'
  const ctx = {
    id: 'offline-p4', question, maxInputChars: 24000, maxTokens: 2048,
    books: bundle.sources.map(source => ({ id: source.id, title: source.title, author: bundle.group.books.find(book => book.id === source.bookId).author })),
    sources: bundle.sources.map(source => ({ ...source, bookId: source.id })),
    complete: async () => { throw new AuditError('replay: model request escaped the local adapter') },
    search: async (id, query, limit) => {
      const source = offers.sources.get(id)
      need(source, 'replay: search did not use a physical source ID')
      const matches = []
      for (const [i, block] of source.blocks.entries()) {
        if (block.text.includes(query)) matches.push(i)
        if (matches.length === limit) break
      }
      return matches
    },
  }
  const outline = { title: '十书离线验收', question, books: bundle.group.books.map(book => {
    const sourceIds = bundle.sources.filter(source => source.bookId === book.id).map(source => source.id)
    return { bookId: sourceIds[0], sourceIds, auxiliaryIds: [], title: book.title, author: book.author,
      scope: book.id === 'b01' ? 'excerpt' : 'unknown', role: '按物理原稿核对通读和复读区间' }
  }), sections: [{ title: '复跑出处与覆盖', question }] }
  const mode = { interrupt: true, split: true }
  const { run, cache, observed } = runtime(ctx, offers, mode)
  let interrupted = false
  try { await readBooks(run, outline) }
  catch (error) { if (error !== interruptions) throw error; interrupted = true }
  need(interrupted, 'controlled interruption did not propagate')
  const saved = outline.books.filter(book => cache.has(`read-pack-${book.bookId}`)).length
  need(saved === 9, 'interruption: expected nine completed sibling packs before propagation')
  const siblingRequests = sum(Object.entries(observed.requestsByBook).filter(([id]) => id !== 'b10').map(([, count]) => count))
  mode.interrupt = false
  const afterInterruption = observed.requests
  const reading = await readBooks(run, outline)
  const recoveryRequests = observed.requests - afterInterruption
  need(reading.packs.length === 10 && !reading.coverage.incomplete, 'recovery: expected ten complete replay packs')
  need(siblingRequests === sum(Object.entries(observed.requestsByBook).filter(([id]) => id !== 'b10').map(([, count]) => count)),
    'recovery: completed siblings requested the adapter again')
  const beforeWarm = observed.requests
  const warm = await readBooks(run, outline)
  need(observed.requests === beforeWarm && equal(reading.packs, warm.packs), 'warm replay: checkpoint changed or made a model request')
  const docs = verifyIntervals(reading, cache)
  const splitChecks = [...cache.keys()].filter(id => id.startsWith('read-pass-b02-1-0-0-slice-')).length
  need(splitChecks === 2 && observed.invalidReplies >= 2 && observed.openedTools > 0, 'expected forced split and local reread tools')
  const readingSources = mapId(reading.sources)
  const replayRefs = new Map()
  const replayClaims = new Map()
  const originalClaimKey = (id, claim) => JSON.stringify([id, claimKey({ ...claim,
    topic: clip(claim.topic, 100), proposition: clip(claim.proposition, 280) })])
  for (const pack of reading.packs) {
    need(pack.notes?.length === 6 && pack.coverage.reread > 0, `${cleanId(pack.book.id)}: missing guide or reread`)
    const refs = mapId(pack.citations)
    for (const cite of refs.values()) {
      need(cite.quote.length <= 100 && isExact(readingSources, cite), `${location(cite)}: replayed short citation cannot jump exactly`)
      replayRefs.set(anchorKey(cite), cite)
    }
    for (const claim of pack.claims) {
      need(claim.citations.length && claim.citations.every(id => refs.has(id)), `${cleanId(claim.id)}: missing replay claim citation`)
      const originalBookId = offers.sources.get(refs.get(claim.citations[0]).sourceId).bookId
      if (claim.core) {
        const key = originalClaimKey(originalBookId, claim)
        const positions = replayClaims.get(key) ?? new Set()
        for (const ref of claim.citations) positions.add(anchorKey(refs.get(ref)))
        replayClaims.set(key, positions)
      }
    }
  }
  const byBook = corpus.books.map(book => ({ bookId: book.id, legacyClaims: book.claims.length,
    replayedLegacyClaims: book.claims.filter(claim => replayClaims.has(originalClaimKey(book.id, claim))).length,
    legacyAnchors: book.anchors.length,
    replayedLegacyAnchors: book.anchors.filter(anchor => anchor.records.some(cite => replayRefs.has(anchorKey(cite)))).length,
    replayedAnchorsOnMatchingClaim: book.anchors.filter(anchor => anchor.records.some(cite =>
      replayClaims.get(originalClaimKey(book.id, anchor.claim))?.has(anchorKey(cite)))).length }))
  const knowledge = await extractKnowledge(run, reading)
  need(knowledge.claims.length === sum(reading.packs.map(pack => pack.claims.length)), 'lexicon replay lost an anchored claim')
  need(knowledge.concepts.every(concept => concept.citations.length && concept.citations.every(id => knowledge.citations.has(id))),
    'lexicon replay: concept has an unresolved citation')
  const replayConcepts = new Set(knowledge.concepts.map(concept => JSON.stringify([concept.bookId, concept.title, concept.definition])))
  const gaps = issueLog()
  for (const book of corpus.books) for (const anchor of book.anchors) {
    if (!anchor.records.some(cite => replayRefs.has(anchorKey(cite)))) gaps.add('legacyAnchorNotSelectedByBoundedAdapter', anchor.key)
    if (!anchor.records.some(cite => replayClaims.get(originalClaimKey(book.id, anchor.claim))?.has(anchorKey(cite)))) {
      gaps.add('legacyAnchorNotReattachedToMatchingClaim', anchor.key)
    }
  }
  for (const concept of offers.concepts) if (!replayConcepts.has(JSON.stringify([concept.replayBookId,
    clip(concept.title, 100), clipLexicalCard(clip(concept.definition, 280), 220)]))) {
    gaps.add('legacyConceptNotSelectedByBoundedAdapter', cleanId(concept.id))
  }
  const degradedBooks = outline.books.filter(book => ['b01', 'b03'].includes(book.bookId))
  const ids = new Set(degradedBooks.flatMap(book => book.sourceIds))
  const degraded = runtime({ ...ctx, sources: ctx.sources.filter(source => ids.has(source.id)),
    books: ctx.books.filter(book => ids.has(book.id)) }, offers, { badBook: 'b01' })
  // A single invalid book must leave the good book available in a partially complete result.
  const partial = await readBooks(degraded.run, { ...outline, books: degradedBooks })
  need(partial.coverage.incomplete && partial.packs.length === 1 && partial.packs[0].book.id === 'b03' &&
    partial.coverage.books.find(book => book.bookId === 'b01').read === 0, 'exhaustion: failed book did not degrade independently')
  return { sources: docs, originalUtf16: sum(docs.map(doc => doc.utf16)), coveredUtf16: sum(docs.map(doc => doc.reached)),
    rereadUtf16: sum(docs.map(doc => doc.reread)), excludedUtf16: sum(docs.map(doc => doc.excluded)),
    packs: reading.packs.length, validatedClaims: knowledge.claims.length, replayedLegacyClaims: sum(byBook.map(book => book.replayedLegacyClaims)),
    replayedLegacyAnchors: sum(byBook.map(book => book.replayedLegacyAnchors)),
    replayedAnchorsOnMatchingClaim: sum(byBook.map(book => book.replayedAnchorsOnMatchingClaim)), exactShortCitations: replayRefs.size,
    conceptsThroughLexicon: knowledge.concepts.length,
    legacyConceptsReplayed: offers.concepts.length - (gaps.result.legacyConceptNotSelectedByBoundedAdapter?.count ?? 0),
    packsPresentBeforeRecovery: saved,
    recoveryRequests, warmReplayRequests: 0, splitChildren: splitChecks, exhaustedScenarioPacks: partial.packs.length,
    exhaustedScenarioGaps: partial.coverage.gaps.length, ...observed, byBook, issues: gaps.result }
}

async function main() {
  const [argument, extra] = process.argv.slice(2)
  need(!extra, 'usage: node --import tsx tools/library/p4-offline.mjs [bundle.json | library-directory]')
  const baseline = await loadBundle(join(studio, '.local', 'legacy.json'), 'studio/.local/legacy.json', true)
  need(equal(baseline.group.books.map(book => book.id), expectedBooks), 'legacy group: expected ordered books b01–b10')
  need(equal(baseline.sources.map(source => source.id), expectedSources) && baseline.sources.every(source =>
    source.bookId === (source.id.startsWith('b02-') ? 'b02' : source.id)), 'legacy group: expected all twelve original sources and three b02 volumes')
  const candidatePath = argument ?? process.env.ZHIMO_WEB_LIBRARY
  const candidate = candidatePath && await loadBundle(resolve(candidatePath), argument ? 'candidate argument' : 'ZHIMO_WEB_LIBRARY')
  const corpus = await loadCorpus(baseline)
  const old = artifact(baseline, corpus, baseline)
  const localReplay = await replay(baseline, corpus)
  const anchors = corpus.books.flatMap(book => book.anchors)
  const result = {
    method: { replay: 'Existing P4 code with a bounded in-memory adapter over legacy evidence. Editorial measurements come from the existing bundle.',
      bodyCoverage: 'This exact citation overlap metric counts a legacy claim when its original location and quote are already cited in prose.',
      sourceAlignment: 'Candidate originals align by exact migrated block texts. Unaligned sources cannot establish identical legacy body anchors.',
      rawCoverage: 'Legacy chunks are compared with book.md after removing page/chapter markers and blank space between lines. P4 distinct spans are checked against the migrated sources.' },
    sourceArtifacts: { books: corpus.books.length, claims: sum(corpus.books.map(book => book.claims.length)), anchors: anchors.length,
      rawLiteralAnchors: anchors.filter(anchor => anchor.inOriginal).length,
      anchorsAtDeclaredMarkdownLocation: anchors.filter(anchor => anchor.atDeclared).length,
      anchorsWithExactImportedJump: anchors.filter(anchor => anchor.records.length).length,
      importedJumpLocations: sum(anchors.map(anchor => anchor.records.length)), legacyChunks: sum(corpus.books.map(book => book.chunks)),
      byBook: corpus.books.map(({ id, claims, anchors, chunks, rawLines, chunkLines }) => ({ bookId: id, claims: claims.length,
        anchors: anchors.length, chunks, rawLines, chunkLines })), issues: corpus.issues },
    existingLegacy: old, localReplay,
    ...(candidate && { candidate: artifact(candidate, corpus, baseline) }),
  }
  console.log(JSON.stringify(result, null, 2))
  if (!old.validates || old.exactCitations !== old.citations || anchors.some(anchor => !anchor.records.length) ||
      (result.candidate && (!result.candidate.validates || result.candidate.exactCitations !== result.candidate.citations ||
        result.candidate.books !== 10 || result.candidate.sources !== 12))) process.exitCode = 1
}

function isExact(sources, cite) {
  const source = sources.get(cite.sourceId)
  return source?.bookId === cite.bookId && Number.isSafeInteger(cite.block) && Number.isSafeInteger(cite.offset) &&
    cite.block >= 0 && cite.offset >= 0 && Boolean(cite.quote?.trim() && source?.blocks[cite.block]?.text.startsWith(cite.quote, cite.offset))
}

function artifact(bundle, corpus, baseline) {
  const issues = issueLog()
  const { group, sources } = bundle
  if (group.books.length !== 10) issues.add('bookCountDiffersFromTenBookBaseline', 'group:books')
  if (sources.length !== 12) issues.add('sourceCountDiffersFromTenBookBaseline', 'group:sources')
  let validates = true
  try { validateReferences(bundle) } catch { validates = false }
  const indexed = mapId(sources)
  const terms = mapId(group.concepts)
  const exact = new Map(Object.entries(group.citations).filter(([id, cite]) => {
    const valid = id === cite.id && isExact(indexed, cite)
    if (!valid) issues.add('invalidCitationJump', cleanId(id))
    return valid
  }))
  const signatures = new Map(baseline.sources.map(source => [digest(source.blocks.map(block => block.text)), source.id]))
  const alignment = new Map(sources.flatMap(source => {
    const original = signatures.get(digest(source.blocks.map(block => block.text)))
    return original ? [[source.id, original]] : []
  }))
  const linkedTerms = new Set()
  let links = 0
  let crossBook = 0
  let linksWithExactEvidence = 0
  for (const term of terms.values()) {
    if (!term.citations.some(id => exact.get(id)?.bookId === term.bookId)) issues.add('conceptWithoutExactCitation', cleanId(term.id))
    for (const link of term.links) {
      links++
      if (link.to === term.id || !terms.has(link.to)) issues.add('unresolvedGraphEdge', `${cleanId(term.id)}:${cleanId(link.to)}`)
      else {
        linkedTerms.add(term.id)
        linkedTerms.add(link.to)
        if (term.bookId !== terms.get(link.to).bookId) crossBook++
        if (link.citations?.length && link.citations.every(id => exact.has(id))) linksWithExactEvidence++
        else issues.add('edgeWithoutExactOwnEvidence', `${cleanId(term.id)}:${cleanId(link.to)}`)
      }
    }
  }
  const bodyKeys = new Set()
  const marked = new Set()
  const bodyBookIds = new Set()
  let bodyBlocks = 0, bodyWithCitation = 0, blocks = 0, markedBlocks = 0, termMarks = 0, ambiguousMarks = 0
  for (const chapter of group.chapters) for (const block of chapter.blocks) {
    blocks++
    const where = `${cleanId(chapter.id)}:${cleanId(block.id)}`
    const prose = ['p', 'quote', 'list', 'table'].includes(block.kind) && chapter.id !== 'sources'
    if (prose) {
      bodyBlocks++
      if (block.citations.some(id => exact.has(id))) bodyWithCitation++
      else issues.add('bodyBlockWithoutExactCitation', where)
      for (const ref of block.citations) {
        const cite = exact.get(ref)
        if (!cite) { issues.add('bodyReferenceWithoutExactJump', where); continue }
        bodyBookIds.add(cite.bookId)
        const sourceId = alignment.get(cite.sourceId)
        if (sourceId) bodyKeys.add(anchorKey({ ...cite, sourceId }))
      }
    }
    if (block.terms.length) markedBlocks++
    let previousEnd = 0
    for (const mark of block.terms) {
      termMarks++
      if (mark.ids.length > 1) ambiguousMarks++
      const exactSpan = Number.isSafeInteger(mark.from) && Number.isSafeInteger(mark.to) && mark.from >= previousEnd &&
        mark.from < mark.to && mark.to <= block.text.length && mark.ids.length && new Set(mark.ids).size === mark.ids.length &&
        mark.ids.every(id => {
          const term = terms.get(id)
          return term && [term.title, ...term.aliases].some(name => name.toLowerCase() === block.text.slice(mark.from, mark.to).toLowerCase())
        })
      if (!exactSpan) issues.add('unresolvedTermSpan', where)
      previousEnd = mark.to
      for (const id of mark.ids) if (terms.has(id)) marked.add(id)
    }
  }
  for (const id of terms.keys()) {
    if (!linkedTerms.has(id)) issues.add('conceptOutsideGraph', cleanId(id))
    if (!marked.has(id)) issues.add('conceptUnmarkedInReader', cleanId(id))
  }
  const byBook = corpus.books.map(book => {
    const used = book.anchors.filter(anchor => anchor.records.some(ref => bodyKeys.has(anchorKey(ref))))
    const usedClaims = new Set(used.map(anchor => anchor.claim))
    for (const claim of book.claims) if (!usedClaims.has(claim)) issues.add('legacyClaimWithoutIdenticalBodyAnchor', `${book.id}:${cleanId(claim.id)}`)
    return { bookId: book.id, legacyClaims: book.claims.length, legacyAnchorCount: book.anchors.length,
      legacyAnchorsIdenticalToBody: used.length, legacyClaimsWithIdenticalBodyAnchor: usedClaims.size,
      legacyClaimsWithoutIdenticalBodyAnchor: book.claims.length - usedClaims.size }
  })
  return { validates, books: group.books.length, sources: sources.length, sourcesAlignedToLegacyBlocks: alignment.size,
    originalBlocks: sum(sources.map(source => source.blocks.length)), citations: Object.keys(group.citations).length, exactCitations: exact.size,
    citationsOver100: [...exact.values()].filter(cite => cite.quote.length > 100).length,
    concepts: terms.size, conceptsMarkedInReader: marked.size, conceptsInGraph: linkedTerms.size,
    links, crossBookLinks: crossBook, linksWithExactOwnEvidence: linksWithExactEvidence, chapters: group.chapters.length,
    readerBlocks: blocks, readerBlocksMarked: markedBlocks, termMarks, ambiguousMarks,
    bodyBlocks, bodyBlocksWithExactCitation: bodyWithCitation, bodyBooksWithExactCitation: bodyBookIds.size,
    legacyClaimsWithIdenticalBodyAnchor: sum(byBook.map(book => book.legacyClaimsWithIdenticalBodyAnchor)),
    legacyClaimsWithoutIdenticalBodyAnchor: sum(byBook.map(book => book.legacyClaimsWithoutIdenticalBodyAnchor)), byBook, issues: issues.result }
}

try { await main() }
catch (error) {
  // External module errors can contain input text. Emit only audit errors with controlled locations.
  console.error(error instanceof AuditError ? error.message : 'Offline audit failed inside a local validator or adapter.')
  process.exitCode = 1
}
