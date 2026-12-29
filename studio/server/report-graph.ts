import type { FastifyInstance } from 'fastify'
import { safeSliceText } from '../shared/annotations.js'
import { validRange, type GetBundle, type ReadingTarget } from '../shared/location.js'
import type { Chapter, Citation, Paragraph, ReadingBundle, SourceDocument } from '../shared/types.js'
import type { ReportGraph } from '../shared/workbench.js'

const APPENDIX_IDS = new Set(['sources', 'appendix', 'references', 'citations'])
const APPENDIX_TITLE = /^(?:附录|(?:出处|参考文献|引文附录|原著出处)(?:$|[\s（(：:、与及和/·\-])|.*(?:出处|引文|参考)附录$)/u
const GAP_BLOCK = /^(?:此处待核实|本节暂缺|未能完成核验|未找到可逐字定位|已撤下无法核实)/u
const MAX_CLAIMS_PER_CHAPTER = 5
const MAX_LABEL_CHARS = 48
const MAX_QUOTE_CHARS = 24

function compactText(text: string): string {
  return text.replace(/\s+/gu, ' ').trim()
}

function truncate(text: string, maxUnits: number): string {
  const clean = compactText(text)
  if (clean.length <= maxUnits) return clean
  return safeSliceText(clean, Math.max(1, maxUnits - 1)).trimEnd() + '…'
}

function leadSentence(text: string, maxUnits = MAX_LABEL_CHARS): string {
  const clean = compactText(text)
  if (clean.length <= maxUnits) return clean
  const match = /^[^。！？!?\n]{8,}[。！？!?]/u.exec(clean)
  if (match && match[0].length <= maxUnits) return match[0]
  return truncate(clean, maxUnits)
}

function isAppendixChapter(chapter: Chapter): boolean {
  if (APPENDIX_IDS.has(chapter.id.trim().toLowerCase())) return true
  return APPENDIX_TITLE.test(chapter.title.trim())
}

function isGapBlock(block: Paragraph): boolean {
  const text = compactText(block.text)
  if (!text) return false
  if (block.citations.length === 0 && GAP_BLOCK.test(text)) return true
  return false
}

function citationSignature(citation: Citation): string {
  return JSON.stringify([citation.sourceId, citation.block, citation.offset, citation.quote])
}

function citationTarget(citation: Citation, sources: Map<string, SourceDocument>): ReadingTarget | undefined {
  const doc = sources.get(citation.sourceId)
  const block = doc?.blocks[citation.block]
  const stop = citation.offset + citation.quote.length
  if (doc?.bookId === citation.bookId && block && validRange(block.text, citation.offset, stop, citation.quote)) {
    return {
      kind: 'source',
      sourceId: citation.sourceId,
      block: citation.block,
      from: citation.offset,
      to: stop,
      text: citation.quote,
    }
  }
  return undefined
}

function selectLegacyClaims(chapter: Chapter, hasCitation: (id: string) => boolean): { block: Paragraph; grounded: boolean }[] {
  const candidates = chapter.blocks.filter(block => !isGapBlock(block) && compactText(block.text).length > 0)
  const citedProse = candidates.filter(
    block => (block.kind === 'p' || block.kind === 'list') && block.citations.some(hasCitation),
  )
  if (citedProse.length > 0) {
    if (citedProse.length <= MAX_CLAIMS_PER_CHAPTER) {
      return citedProse.map(block => ({ block, grounded: true }))
    }
    const ranked = citedProse
      .map((block, index) => ({ block, index, score: block.citations.filter(hasCitation).length }))
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .slice(0, MAX_CLAIMS_PER_CHAPTER)
      .sort((a, b) => a.index - b.index)
    return ranked.map(item => ({ block: item.block, grounded: true }))
  }

  const citedQuotes = candidates.filter(
    block => block.kind === 'quote' && block.citations.some(hasCitation),
  )
  if (citedQuotes.length > 0) {
    return citedQuotes.slice(0, MAX_CLAIMS_PER_CHAPTER).map(block => ({ block, grounded: true }))
  }

  const fallback = candidates.filter(block => block.kind === 'p' || block.kind === 'list' || block.kind === 'quote')
  if (fallback.length > 0) {
    return fallback.slice(0, 2).map(block => ({ block, grounded: false }))
  }
  return []
}

/**
 * Pure synchronous derivation of a lightweight backbone graph from the current
 * group edition (old or new reports). Makes zero model or network calls.
 */
export function buildReportGraph(bundle: ReadingBundle): ReportGraph {
  const { group, sources } = bundle
  const sourceMap = new Map(sources.map(source => [source.id, source]))
  const bookMap = new Map(group.books.map(book => [book.id, book]))

  const nodes: ReportGraph['nodes'] = []
  const edges: ReportGraph['edges'] = []
  const nodeIds = new Set<string>()
  const edgeKeys = new Set<string>()
  const canonicalCitations = new Map<string, string>()
  const gapIds = new Map<string, string>()
  const checkedTargets = new Map<string, ReadingTarget | undefined>()

  function verifiedTarget(id: string) {
    if (!checkedTargets.has(id)) {
      const citation = group.citations[id]
      checkedTargets.set(id, citation ? citationTarget(citation, sourceMap) : undefined)
    }
    return checkedTargets.get(id)
  }

  const hasCitation = (id: string) => Boolean(verifiedTarget(id))

  function addNode(node: ReportGraph['nodes'][number]): string {
    if (!nodeIds.has(node.id)) {
      nodeIds.add(node.id)
      nodes.push(node)
    }
    return node.id
  }

  function addEdge(from: string, to: string, label?: string): void {
    if (!nodeIds.has(from) || !nodeIds.has(to) || from === to) return
    const key = `${from}\u0000${to}\u0000${label ?? ''}`
    if (edgeKeys.has(key)) return
    edgeKeys.add(key)
    edges.push(label ? { from, to, label } : { from, to })
  }

  function ensureCitationNode(citationId: string): string | undefined {
    const citation = group.citations[citationId]
    const target = verifiedTarget(citationId)
    if (!target) return undefined
    const sig = citationSignature(citation)
    const existing = canonicalCitations.get(sig)
    if (existing) return existing

    const book = bookMap.get(citation.bookId)
    const labelBase = compactText(citation.label)
    const withBook = book && !labelBase.includes(book.title) ? `《${book.title}》${labelBase}` : labelBase
    const quoteSnippet = truncate(citation.quote, MAX_QUOTE_CHARS)
    const label = quoteSnippet ? `${truncate(withBook || '原著出处', 24)}：「${quoteSnippet}」` : truncate(withBook || citation.id, MAX_LABEL_CHARS)
    const nodeId = `cite:${citation.id}`
    addNode({
      id: nodeId,
      label,
      citationId: citation.id,
      target,
    })
    canonicalCitations.set(sig, nodeId)
    return nodeId
  }

  function addGapNode(id: string, parentId: string, rawText: string, edgeLabel: string, target?: ReadingTarget): void {
    const clean = compactText(rawText)
    if (!clean) return
    const normalized = clean.replace(/^缺口[：:]\s*/u, '')
    const existing = gapIds.get(normalized)
    if (existing) return addEdge(parentId, existing, edgeLabel)
    gapIds.set(normalized, id)
    const label = `缺口：${truncate(normalized, MAX_LABEL_CHARS - 3)}`
    addNode({ id, label, ...(target ? { target } : {}) })
    addEdge(parentId, id, edgeLabel)
  }

  const rootId = 'report-root'
  addNode({ id: rootId, label: truncate(group.title || '研究报告', MAX_LABEL_CHARS) })

  const contentChapters = group.chapters.filter(chapter => !isAppendixChapter(chapter))

  for (const [chapterIndex, chapter] of contentChapters.entries()) {
    const chapterNodeId = `chapter:${chapter.id}`
    const firstBlock = chapter.blocks.find(block => compactText(block.text).length > 0) ?? chapter.blocks[0]
    addNode({
      id: chapterNodeId,
      label: `${chapterIndex + 1}. ${truncate(chapter.title || chapter.id, MAX_LABEL_CHARS - 4)}`,
      ...(firstBlock ? { target: { kind: 'block', chapterId: chapter.id, blockId: firstBlock.id } } : {}),
    })
    addEdge(rootId, chapterNodeId, '章节')

    const blockMap = new Map(chapter.blocks.map(block => [block.id, block]))
    const chapterTopics = (group.topics ?? []).filter(topic => topic.chapterId === chapter.id)
    const chapterLinkedCitations = new Set<string>()
    let chapterGapCount = 0

    // 1. Capture explicit redacted/notice gap blocks in the chapter.
    for (const block of chapter.blocks) {
      if (isGapBlock(block)) {
        chapterGapCount += 1
        addGapNode(
          `gap:${chapter.id}:${block.id}`,
          chapterNodeId,
          block.text,
          '缺口',
          { kind: 'block', chapterId: chapter.id, blockId: block.id },
        )
      }
    }

    // 2. Derive grounded argument nodes from TopicLocation (new reports) or current blocks (old reports).
    if (chapterTopics.length > 0) {
      const seenArgBlocks = new Set<string>()
      for (const [topicIdx, topic] of chapterTopics.entries()) {
        let grounded = false
        for (const blockId of topic.argumentIds) {
          const block = blockMap.get(blockId)
          if (!block?.text.trim() || isGapBlock(block)) continue
          const validCites = block.citations.filter(hasCitation)
          grounded ||= validCites.length > 0
          if (seenArgBlocks.has(blockId)) continue
          seenArgBlocks.add(blockId)
          const claimId = `claim:${chapter.id}:${block.id}`
          addNode({
            id: claimId,
            label: leadSentence(block.text),
            target: { kind: 'block', chapterId: chapter.id, blockId: block.id },
          })
          addEdge(chapterNodeId, claimId, validCites.length > 0 ? '有据论点' : '正文摘录')

          for (const cid of validCites) {
            const citeNodeId = ensureCitationNode(cid)
            if (citeNodeId) {
              addEdge(claimId, citeNodeId, '原著证据')
              chapterLinkedCitations.add(citeNodeId)
            }
          }
        }
        if (topic.hasGaps || !grounded) {
          chapterGapCount += 1
          const reason = grounded ? `${topic.question}（本节有缺口）` : `${topic.question}（未保留有据论证）`
          const headingBlock = blockMap.get(topic.headingId)
          addGapNode(
            `gap:${chapter.id}:topic-${topicIdx}`,
            chapterNodeId,
            reason,
            '缺口',
            headingBlock ? { kind: 'block', chapterId: chapter.id, blockId: headingBlock.id } : undefined,
          )
        }
      }
    } else {
      const selected = selectLegacyClaims(chapter, hasCitation)
      const seenClaimText = new Set<string>()
      for (const { block, grounded } of selected) {
        const snippet = leadSentence(block.text)
        const dedupeKey = compactText(snippet)
        if (!dedupeKey || seenClaimText.has(dedupeKey)) continue
        seenClaimText.add(dedupeKey)

        const claimId = `claim:${chapter.id}:${block.id}`
        const label = grounded ? snippet : `正文摘录：${truncate(snippet, MAX_LABEL_CHARS - 5)}`
        addNode({
          id: claimId,
          label,
          target: { kind: 'block', chapterId: chapter.id, blockId: block.id },
        })
        addEdge(chapterNodeId, claimId, grounded ? '有据论点' : '正文摘录')

        for (const cid of block.citations) {
          const citeNodeId = ensureCitationNode(cid)
          if (citeNodeId) {
            addEdge(claimId, citeNodeId, '原著证据')
            chapterLinkedCitations.add(citeNodeId)
          }
        }
      }
    }

    // 3. Attach remaining chapter citations (e.g. from standalone quote blocks) without duplicating nodes.
    for (const block of chapter.blocks) {
      if (isGapBlock(block)) continue
      for (const cid of block.citations) {
        const citeNodeId = ensureCitationNode(cid)
        if (citeNodeId && !chapterLinkedCitations.has(citeNodeId)) {
          addEdge(chapterNodeId, citeNodeId, '原著证据')
          chapterLinkedCitations.add(citeNodeId)
        }
      }
    }

    // 4. Mark empty / uncited section gap explicitly if no grounded evidence or gap was recorded.
    if (chapterLinkedCitations.size === 0 && chapterGapCount === 0) {
      addGapNode(
        `gap:${chapter.id}:uncited`,
        chapterNodeId,
        '本节暂缺可核验的原著出处',
        '缺口',
        firstBlock ? { kind: 'block', chapterId: chapter.id, blockId: firstBlock.id } : undefined,
      )
    }
  }

  // 5. Surface group-level gaps explicitly.
  for (const [index, gapText] of (group.gaps ?? []).entries()) {
    addGapNode(`gap:group:${index}`, rootId, gapText, '待核实缺口')
  }

  if (group.incomplete && gapIds.size === 0) {
    addGapNode('gap:incomplete', rootId, '部分内容尚未完成核验，保留已有出处', '待核实缺口')
  }

  return {
    title: group.title,
    nodes,
    edges,
  }
}

export function registerReportGraph(app: FastifyInstance, getBundle: GetBundle): void {
  app.get<{ Params: { groupId: string } }>('/api/groups/:groupId/report-graph', async (req, res) => {
    const bundle = getBundle(req.params.groupId)
    if (!bundle || bundle.group.id !== req.params.groupId) {
      return res.code(404).send({ error: '找不到这份阅读资料，请返回书架重试。' })
    }
    return buildReportGraph(bundle)
  })
}
