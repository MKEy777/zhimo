import { z } from 'zod'
import type { CompositionContext, Manuscript, Outline } from '../../shared/commission.js'
import type { BookCoverage } from '../../shared/research.js'
import { budget, complete } from '../composition/schema.js'
import { UnitExhausted } from './contract.js'
import type { BookPack, Claim, ReadingResult, ResearchRun } from './contract.js'
import { extract, readingBudget } from './evidence.js'
import type { EvidenceSource, Findings } from './evidence.js'
import { partition, passage, SpanCoverage, spanOf, subdivide } from './passages.js'
import type { Passage, Span } from './passages.js'
import { settledMap, synthesize } from './synthesis.js'

function assignments(ctx: CompositionContext, outline: Outline) {
  const indexed = new Map(ctx.sources.map(source => [source.id, source]))
  const used = new Set<string>()
  function bindIds(ids: string[], bookId: string) {
    return ids.map(id => {
      const source = indexed.get(id)
      if (!source || used.has(id)) throw new Error('已确认的深读计划含无效或重复的书稿分配。')
      used.add(id)
      return { ...source, bookId }
    })
  }
  const books = outline.books.map(assignment => {
    const { bookId, sourceIds = [bookId], auxiliaryIds = [] } = assignment
    if (sourceIds[0] !== bookId) throw new Error('深读计划的逻辑书 ID 必须等于其首份主稿 ID。')
    const main = bindIds(sourceIds, bookId)
    const auxiliary = bindIds(auxiliaryIds, bookId)
    const original = ctx.books.find(book => book.id === indexed.get(bookId)?.bookId)
    const book = { id: bookId, title: assignment.title?.trim() || original?.title || main[0].title,
      author: assignment.author ?? original?.author ?? '' }
    return { book, assignment, main, auxiliary }
  })
  if (!books.length || used.size !== indexed.size) throw new Error('已确认的深读计划须分配全部书稿。')
  return books
}

function location(rows: Span[], source?: Manuscript) {
  const first = rows[0]
  const last = rows.at(-1)!
  const wholeEnd = source?.blocks[last.block]?.text.length === last.to
  if (first.block === last.block) {
    const slice = !first.from && wholeEnd ? '' : `（第 ${first.from + 1}–${last.to} 个字符）`
    return `第 ${first.block + 1} 段${slice}`
  }
  if (!first.from && wholeEnd) return `第 ${first.block + 1}–${last.block + 1} 段`
  return `第 ${first.block + 1} 段${first.from ? `第 ${first.from + 1} 个字符` : ''}至第 ${last.block + 1} 段${wholeEnd ? '' : `第 ${last.to} 个字符`}`
}

type SourcePlan = EvidenceSource & ReturnType<typeof partition>
type BookPlan = ReturnType<typeof assignments>[number]

function prepare(run: ResearchRun, outline: Outline, plan: BookPlan) {
  const { book, assignment, main, auxiliary } = plan
  const context = budget(run.ctx)
  const cap = Math.min(600, Math.floor(context / 12))
  const relevant = outline.sections.filter(section => !section.bookIds || section.bookIds.includes(book.id))
  const metadata = {
    question: outline.question.slice(0, cap), book: { title: book.title.slice(0, 160), author: book.author.slice(0, 100) },
    role: assignment.role.slice(0, 200), scope: assignment.scope ?? 'unknown',
    topics: relevant.map(section => `${section.title} ${section.question}`).join(' / ').slice(0, cap),
  }
  // Read the author's line of thought before exposing the research question.
  // Otherwise a narrow assignment can make every chapter look like an example of it.
  const survey = { book: metadata.book, scope: metadata.scope,
    method: '先按本书自身的关切独立通读。概括这一部分实际讲什么、为什么这样安排、如何推进或修正前文。各篇议题不同就分开保留。' }
  function source(manuscript: Manuscript, auxiliary: boolean): SourcePlan {
    const file = { title: manuscript.title.slice(0, 150), auxiliary }
    const room = readingBudget(run.ctx, { ...survey, file })
    return { manuscript, auxiliary, ...partition(manuscript, Math.max(250, room - Math.min(1100, Math.floor(room / 4)))) }
  }
  const sources = [...main.map(file => source(file, false)), ...auxiliary.map(file => source(file, true))]
  const coverage: BookCoverage = { bookId: book.id, title: book.title, scope: metadata.scope,
    total: sources.reduce((count, source) => count + source.total, 0), excluded: sources.reduce((count, source) => count + source.excluded, 0),
    read: 0, reread: 0, claims: 0, covered: 0, concepts: 0, gaps: [] }
  return { ...plan, metadata, survey, sources, coverage }
}

type Prepared = ReturnType<typeof prepare>

function focusWindow(source: Manuscript, row: Passage, offset: number, maximum: number): Passage {
  const original = source.blocks[row.block].text
  let from = Math.max(row.from, offset - Math.floor(maximum * 0.3))
  if (original.charCodeAt(from) >= 0xdc00 && original.charCodeAt(from) <= 0xdfff) from--
  let to = Math.min(row.to, from + maximum)
  if (original.charCodeAt(to) >= 0xdc00 && original.charCodeAt(to) <= 0xdfff) to--
  return { ...row, from, to, text: original.slice(from, to) }
}

function adjacentPassages(source: SourcePlan, row: Passage, offset: number, room: number) {
  const { manuscript, flags } = source
  const central = focusWindow(manuscript, { ...row, from: 0, to: manuscript.blocks[row.block].text.length }, offset,
    Math.min(3200, Math.floor(room / 3)))
  const neighbors = [row.block - 1, row.block + 1].flatMap(block => {
    if (!flags[block]) return []
    const text = manuscript.blocks[block].text
    const limit = Math.min(1100, Math.floor(room / 9))
    const from = block < row.block ? Math.max(0, text.length - limit) : 0
    const to = block < row.block ? text.length : Math.min(text.length, limit)
    const startCode = text.charCodeAt(from), endCode = text.charCodeAt(to)
    return [passage(manuscript, block, startCode >= 0xdc00 && startCode <= 0xdfff ? from - 1 : from,
      endCode >= 0xdc00 && endCode <= 0xdfff ? to - 1 : to)]
  })
  return [central, ...neighbors].sort((a, b) => a.block - b.block)
}

type Unverified = NonNullable<Findings['withheld']>[number]
type FirstPass = { rows: Passage[]; leaves: Findings[] }[]

/** Modern questions and the original text may have no words in common.
 * Offer the supervisor only first-pass topics with verified anchors in this
 * physical file. A selection schedules a reread and is never itself evidence. */
async function chooseRereads(ctx: CompositionContext, firstPass: FirstPass, question: string, sourceId: string) {
  const topics = new Map<number, Set<string>>()
  for (const { leaves } of firstPass) for (const leaf of leaves) {
    const citations = new Map(leaf.citations.map(cite => [cite.id, cite]))
    for (const claim of leaf.claims) for (const id of claim.citations) {
      const citation = citations.get(id)
      if (!citation || citation.sourceId !== sourceId) continue
      const set = topics.get(citation.block) ?? new Set<string>()
      set.add(claim.topic || claim.proposition)
      topics.set(citation.block, set)
    }
  }
  if (topics.size < 2) return []
  const room = budget(ctx) - JSON.stringify(question).length - 700
  const rows = [...topics].map(([block, titles]) => ({ block, topic: [...titles].join(' / ').slice(0, 96).replace(/[\ud800-\udbff]$/u, '') }))
  // Sample across the whole file if even these compact notes exceed the context.
  let choices = rows
  while (choices.length > 1 && JSON.stringify(choices).length > room) {
    const size = Math.floor(choices.length * 0.8)
    choices = Array.from({ length: size }, (_, i) => rows[Math.round(i * (rows.length - 1) / Math.max(1, size - 1))])
  }
  if (choices.length < 2) return []
  const result = await complete(ctx,
    '原稿检索没有可用结果。从本稿通读笔记中选择最值得回读的原文段落，寻找直接依据、相反情形和适用条件。按优先次序返回 {blocks:[段落编号]}，最多4项，只抄 choices 中的 block。没有相关项就返回空数组。',
    { operation: 'choose_rereads', question, choices }, z.object({ blocks: z.array(z.unknown()) }))
  const offered = new Set(choices.map(row => row.block))
  return [...new Set(result?.blocks.filter((block): block is number => typeof block === 'number' && offered.has(block)))].slice(0, 4)
}

function targets(chunkFindings: FirstPass, ranked: number[], topic: string) {
  const windows = Math.min(6, Math.max(1, Math.ceil(chunkFindings.length / 12)))
  const chosen: { row: Passage; offset: number; question: string; dependency: string; index: number; unchecked?: Unverified }[] = []
  const selections: { rows: Passage[]; leaf: Findings; index: number }[] = []
  for (let i = 0; i < windows; i++) {
    const candidates = chunkFindings.slice(Math.floor(i * chunkFindings.length / windows), Math.floor((i + 1) * chunkFindings.length / windows))
      .flatMap(({ rows, leaves }) => leaves.map(leaf => ({ rows, leaf, rank: Number(!!leaf.withheld?.length) * 10 + Number(!!leaf.focus) * 4 + Number(!!leaf.gap) * 3 +
        Number(leaf.claims.some(claim => claim.core)) * 2 + Number(leaf.claims.length > 0) })))
    const best = candidates.sort((a, b) => b.rank - a.rank)[0]
    if (best) selections.push({ ...best, index: i })
  }
  // A gap in one chapter must not consume the reread intended for a different
  // chapter. Keep additional attempts bounded to one per partially read leaf.
  const picked = new Set(selections.map(item => item.leaf.id))
  for (const { rows, leaves } of chunkFindings) for (const leaf of leaves) {
    if (!picked.has(leaf.id) && leaf.withheld?.some(item => item.proposition)) {
      selections.push({ rows, leaf, index: windows + selections.length })
    }
  }
  for (const { leaf, rows, index } of selections) {
    const unchecked = leaf.withheld?.find(claim => claim.proposition)
    const focus = unchecked ? { block: unchecked.block, question: `复核这条待查命题的逐字依据和说话者：${unchecked.proposition}`,
      query: unchecked.topic } : leaf.focus
    const cite = leaf.citations.find(cite => focus === undefined || cite.block === focus.block)
    const ownRows = rows.filter(row => leaf.exposed.some(span => span.sourceId === row.sourceId && span.block === row.block &&
      row.from <= span.from && span.to <= row.to))
    const row = ownRows.find(row => unchecked && row.block === unchecked.block) ??
      ownRows.find(row => cite && row.block === cite.block && row.from <= cite.offset && cite.offset < row.to) ??
      ownRows.find(row => row.block === focus?.block) ?? ownRows[0]
    if (!row) continue
    const question = focus?.question ?? (leaf.claims[0] ? `复核「${leaf.claims[0].topic}」的承重依据、限定与说话者。` : '复核本段能否为本书主干提供确切的原文依据。')
    const available = leaf.exposed.find(span => span.sourceId === row.sourceId && span.block === row.block &&
      row.from <= span.from && span.to <= row.to)!
    const offset = cite?.block === row.block ? cite.offset : row.text.indexOf(focus?.query || '\0')
    chosen.push({ row: { ...row, ...available }, offset: Math.max(available.from, cite?.block === row.block ? offset : row.from + offset),
      question: [question, focus?.query && `检索词：${focus.query}`].filter(Boolean).join(' ').slice(0, 280),
      dependency: leaf.id, index, unchecked })
  }
  // Start a separate, bounded question-led pass in physically located passages.
  // Agent tools may then follow a different lead or retrieve counterexamples.
  const visited = new Set(chosen.filter(item => !item.unchecked).map(item => item.row.block))
  const quota = Math.min(4, Math.ceil(chunkFindings.length / 10))
  let added = 0
  for (const block of ranked) {
    if (added >= quota) break
    if (visited.has(block)) continue
    const group = chunkFindings.find(item => item.rows.some(row => row.block === block))
    const leaf = group?.leaves.find(item => item.exposed.some(span => span.block === block))
    const row = group?.rows.find(item => item.block === block)
    if (!row || !leaf) continue
    chosen.push({ row, offset: row.from, question: `围绕读者问题复读，寻找具体情境、反例与适用条件。先核对检索命中是否相关。 ${topic}`.slice(0, 280),
      dependency: leaf.id, index: windows + selections.length + added++ })
    visited.add(block)
  }
  return chosen
}

function glossary(findings: Findings[]) {
  const terms = new Map<string, BookPack['glossary'][number]>()
  for (const { glossary } of findings) for (const term of glossary) {
    const key = JSON.stringify([term.title, term.definition])
    const same = terms.get(key)
    terms.set(key, same ? { ...term, aliases: [...new Set([...same.aliases, ...term.aliases])],
      citations: [...new Set([...same.citations, ...term.citations])] } : term)
  }
  return [...terms.values()]
}

function claimKey(claim: Claim) {
  return JSON.stringify([claim.topic, claim.proposition, claim.premises, claim.argument, claim.scope, claim.counter,
    claim.voice, claim.speaker])
}

function mergeClaims(findings: Findings[]) {
  const claims = new Map<string, Claim>()
  for (const { claims: extracted } of findings) for (const claim of extracted) {
    const key = claimKey(claim)
    const previous = claims.get(key)
    claims.set(key, previous ? { ...previous, core: previous.core || claim.core,
      citations: [...new Set([...previous.citations, ...claim.citations])],
      sourceUnitIds: [...new Set([...previous.sourceUnitIds, ...claim.sourceUnitIds])] } : claim)
  }
  return [...claims.values()]
}

async function readBook(run: ResearchRun, plan: Prepared, report: (value: BookCoverage) => void) {
  const { book, metadata, survey, sources } = plan
  const parentId = `read-book-${book.id}`
  return run.unit({ id: parentId, role: 'supervisor', stage: 'evidence', label: `逐稿研读《${book.title}》`, bookId: book.id }, async () => {
    const volumes = sources.map(({ manuscript, auxiliary, total, excluded }) => ({
      sourceId: manuscript.id, title: manuscript.title, auxiliary, total, excluded, read: 0, reread: 0,
    }))
    const ranges = new Map(volumes.map(volume => [volume.sourceId, {
      volume, read: new SpanCoverage(), reread: new SpanCoverage(),
    }]))
    const terms = new Set<string>()
    const propositions = new Set<string>()
    const resolved = new Set<Unverified>()
    const unread: { title: string; spans: Span[] }[] = []
    const coverage = { ...plan.coverage, sources: volumes, gaps: [] as string[] }
    const index = new Map(sources.map(source => [source.manuscript.id, source]))
    function gap(message: string) {
      if (coverage.gaps.includes(message)) return
      coverage.gaps.push(message)
      report(coverage)
    }
    function accepted(findings: Findings, reviewing: boolean, label: string) {
      for (const span of findings.exposed) {
        const range = ranges.get(span.sourceId)!
        const kind = reviewing ? 'reread' : 'read'
        const previous = range[kind].length
        range[kind].add([span])
        range.volume[kind] = range[kind].length
        coverage[kind] += range[kind].length - previous
      }
      for (const claim of findings.claims) propositions.add(claimKey(claim))
      coverage.claims = propositions.size
      coverage.covered = propositions.size
      for (const term of findings.glossary) terms.add(JSON.stringify([term.title, term.definition]))
      coverage.concepts = terms.size
      if (findings.gap) gap(`${label}：${findings.gap}`)
      else report(coverage)
      return findings
    }
    const groups = await settledMap(sources, 2, async (source, fileIndex) => {
      const manuscript = source.manuscript
      const file = { title: manuscript.title.slice(0, 150), auxiliary: source.auxiliary }
      const title = `${source.auxiliary ? '附稿' : '主稿'}《${manuscript.title}》`
      if (!source.chunks.length) gap(`${title}没有可研读的正文。`)
      const firstPass = await settledMap(source.chunks, 4, async (rows, chunkIndex) => {
        const id = `read-pass-${book.id}-${fileIndex}-${chunkIndex}`
        async function scan(unitId: string, spans: Passage[], container: string, split: boolean): Promise<Findings[]> {
          run.signal.throwIfAborted()
          const label = `${title} ${split ? '重新分段通读' : '通读'}${location(spans, manuscript)}`
          try {
            const found = await run.unit({ id: unitId, role: 'researcher', stage: 'evidence', parentId: container, label,
              bookId: book.id, input: spans.map(spanOf) }, (ctx, attempt) =>
              extract(ctx, unitId, book, { ...survey, file }, spans, index, run.signal, attempt))
            return [accepted(found, false, label)]
          } catch (error) {
            run.signal.throwIfAborted()
            if (!(error instanceof UnitExhausted)) throw error
            const smaller = split ? [] : subdivide(spans)
            if (smaller.length) return (await settledMap(smaller, 2, (piece, i) => scan(`${unitId}-slice-${i}`, piece, unitId, true))).flat()
            unread.push({ title, spans: spans.map(spanOf) })
            return []
          }
        }
        return { rows, leaves: await scan(id, rows, parentId, false) }
      })
      let ranked: number[] = []
      if (metadata.question && firstPass.length > 1 && source.flags.filter(Boolean).length > 1) {
        const leaves = firstPass.flatMap(chunk => chunk.leaves)
        const seen = new Set(leaves.flatMap(leaf => leaf.exposed.map(span => span.block)))
        try {
          ranked = await run.unit({ id: `read-locate-${book.id}-${fileIndex}`, role: 'supervisor', stage: 'evidence', parentId,
            label: `定位《${manuscript.title}》中与问题相关的段落`, bookId: book.id,
            input: [manuscript.id, metadata.question], dependsOn: leaves.map(leaf => leaf.id), toolRounds: 0 }, async ctx => {
            const found = (await ctx.search(manuscript.id, metadata.question, 12)).filter(block => seen.has(block))
            return found.length ? found : chooseRereads(ctx, firstPass, metadata.question, manuscript.id)
          })
        } catch (error) {
          if (!(error instanceof UnitExhausted)) throw error
          // The independent core and gap rereads remain available.
        }
      }
      const secondPass = await settledMap(targets(firstPass, ranked, metadata.question), 2, async ({ row, offset, question, dependency, index: i, unchecked }) => {
        run.signal.throwIfAborted()
        const windows = adjacentPassages(source, row, offset, readingBudget(run.ctx, { ...metadata, file }))
        const id = `read-reread-${book.id}-${fileIndex}-${i}`
        const label = `${title} 复读${location(windows, manuscript)}`
        const target = unchecked && { ...unchecked, sourceId: unchecked.sourceId ?? manuscript.id, block: unchecked.block ?? row.block }
        if (target && (target.sourceId !== manuscript.id || target.block !== row.block)) return []
        try {
          const found = await run.unit({ id, role: 'rereader', stage: 'evidence', parentId, label, bookId: book.id,
            input: { ranges: windows.map(spanOf), question, target }, dependsOn: [dependency], toolRounds: target ? 0 : undefined }, (ctx, attempt) =>
            extract(ctx, id, book, target ? { file, book: metadata.book, method: '专门复核候选，只返回 correction 或 null。' }
              : { ...metadata, file, method: attempt > 1 ? '先核可逐字定位的限定或相邻原文。' : '结合读者问题和研究要点，沿通读线索复核。必要时检索同书其他位置，找出直接回应和反例。' },
              windows, index, run.signal, attempt, question, target))
          if (unchecked && found.rechecked) resolved.add(unchecked)
          accepted(found, true, label)
          return target && !found.rechecked ? [] : [found]
        } catch (error) {
          run.signal.throwIfAborted()
          if (!(error instanceof UnitExhausted)) throw error
          if (!target) gap(`${label}未能核实：${question}`)
          return []
        }
      })
      const originals = firstPass.flatMap(chunk => chunk.leaves)
      return { title: manuscript.title, auxiliary: source.auxiliary, originals, leaves: [...originals, ...secondPass.flat()] }
    })
    run.signal.throwIfAborted()
    for (const entry of unread) {
      const missing = entry.spans.flatMap(span => ranges.get(span.sourceId)!.read.missing(span))
      if (missing.length) gap(`${entry.title}原文区间待读：${missing.map(span => location([span])).join('、')}。`)
    }
    const findings = groups.flatMap(group => group.leaves)
    const claims = mergeClaims(findings)
    const citations = [...new Map(findings.flatMap(leaf => leaf.citations).map(cite => [cite.id, cite])).values()]
    const citationIndex = new Map(citations.map(cite => [cite.id, cite]))
    const verified = new Map<string, Claim[]>()
    for (const claim of claims) {
      const same = verified.get(claim.proposition) ?? []
      same.push(claim)
      verified.set(claim.proposition, same)
    }
    for (const leaf of groups.flatMap(group => group.originals)) {
      const withheld = leaf.withheld?.filter(candidate => !resolved.has(candidate) && !verified.get(candidate.proposition)?.some(claim =>
        candidate.voice === claim.voice && (claim.voice !== 'reported' || candidate.speaker === claim.speaker) &&
        claim.citations.some(id => {
          const cite = citationIndex.get(id)!
          return (!candidate.sourceId || candidate.sourceId === cite.sourceId) && (candidate.block === undefined || candidate.block === cite.block) &&
            leaf.exposed.some(span => span.sourceId === cite.sourceId && span.block === cite.block &&
              cite.offset >= span.from && cite.offset + cite.quote.length <= span.to)
        }))) ?? []
      if (!withheld.length) continue
      const first = leaf.exposed[0]
      const source = index.get(first.sourceId)?.manuscript
      const blocks = [...new Set(withheld.flatMap(claim => claim.block !== undefined &&
        leaf.exposed.some(span => span.sourceId === first.sourceId && span.block === claim.block) ? [claim.block + 1] : []))]
      gap(`《${source?.title ?? book.title}》${blocks.length ? `第 ${blocks.join('、')} 段` : location([first], source)}有 ${withheld.length} 条候选命题缺少可核实的引文或归属。`)
    }
    const cited = new Set(claims.flatMap(claim => claim.citations.map(ref => citationIndex.get(ref)?.sourceId)))
    for (const source of plan.main) if (!cited.has(source.id)) gap(`主稿《${source.title}》缺少可逐字核验的命题证据。`)
    if (!plan.main.some(source => cited.has(source.id))) return { coverage }
    if (!claims.some(claim => claim.core)) gap('已核实的命题中尚未辨认出主稿的核心命题。')
    const narrative = await synthesize(run, book, parentId, groups, citations, coverage, gap)
    const pack = await run.unit<BookPack>({ id: `read-pack-${book.id}`, role: 'synthesizer', stage: 'evidence', parentId,
      label: `交付《${book.title}》的研读书包`, bookId: book.id,
      dependsOn: [`read-guide-${book.id}`, ...findings.map(leaf => leaf.id)], input: coverage.gaps }, async () => ({
      ...narrative, book, claims, citations, coverage, glossary: glossary(findings),
      openQuestions: [...new Set([...narrative.openQuestions, ...findings.flatMap(leaf => leaf.questions)])],
    }))
    return { pack, coverage: pack.coverage }
  })
}

export async function readBooks(run: ResearchRun, outline: Outline, skipped: readonly string[] = [],
  previous: readonly BookCoverage[] = []): Promise<ReadingResult> {
  run.signal.throwIfAborted()
  const plans = assignments(run.ctx, outline).map(plan => prepare(run, outline, plan))
  const books = plans.map(plan => plan.book)
  const sources = plans.flatMap(plan => [...plan.main, ...plan.auxiliary])
  const progress = plans.map(plan => {
    if (!skipped.includes(plan.book.id)) return plan.coverage
    const saved = previous.find(book => book.bookId === plan.book.id) ?? plan.coverage
    return { ...saved, gaps: [...new Set([...saved.gaps, '已按用户选择跳过本书的研究。'])] }
  })
  const snapshot = () => {
    const books = progress.map(book => ({ ...book, gaps: [...book.gaps] }))
    const gaps = books.flatMap(book => book.gaps.map(gap => gap.includes(`《${book.title}》`) ? gap : `《${book.title}》${gap}`))
    return { books, gaps, incomplete: gaps.length > 0 }
  }
  run.coverage(snapshot())
  const results = await settledMap(plans, plans.length, async (plan, i) => {
    const report = (value: BookCoverage) => {
      run.signal.throwIfAborted()
      progress[i] = value
      run.coverage(snapshot())
    }
    if (skipped.includes(plan.book.id)) return { coverage: progress[i], pack: undefined }
    const result = await readBook(run, plan, report)
    report(result.coverage)
    return result
  })
  const packs = results.flatMap(result => result.pack ? [result.pack] : [])
  return { books, sources, packs, coverage: snapshot() }
}
