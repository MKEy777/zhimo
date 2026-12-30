import type { ReaderGroup } from '../../shared/types.js'
import type { ResearchArchive } from '../../shared/archive.js'

function check(ok: unknown, label: string): asserts ok {
  if (!ok) throw new Error('研究资料校验失败，' + label)
}

function unique<T extends { id: string }>(rows: T[]) {
  const result = new Map(rows.map(row => [row.id, row]))
  check(result.size === rows.length && rows.every(row => typeof row.id === 'string' && row.id.length), '编号重复或为空')
  return result
}

/** Run against the publication, before applying personal rewrites. The caller
 * also checks every group citation directly against its physical source. */
export function validateArchive(group: ReaderGroup, data?: ResearchArchive) {
  if (!data && !group.hasResearch) return
  check(group.hasResearch && data?.version === 1 && group.format === 'reader', '版本不匹配')
  const entries = unique(data.entries)
  const claims = unique(data.claims ?? [])
  const seenSenses = new Set<string>()
  const findings = unique(data.findings)
  const books = new Set(group.books.map(row => row.id))
  const senses = unique(group.concepts)
  const blocks = new Map(group.chapters.map(ch => [ch.id, new Set(ch.blocks.map(row => row.id))]))
  const refs = new Map(Object.entries(data.citations))
  for (const [id, ref] of refs) {
    const cite = group.citations[id]
    check(cite && ref.id === id && cite.bookId === ref.bookId && cite.sourceId === ref.sourceId &&
      cite.block === ref.block && cite.offset === ref.offset && cite.quote === ref.quote && cite.label === ref.label, '出处与原稿不符')
  }
  for (const claim of claims.values()) {
    check(typeof claim.core === 'boolean' && claim.proposition.trim() && books.has(claim.bookId) && claim.citations.length &&
      claim.citations.every(id => refs.get(id)?.bookId === claim.bookId), '命题缺少原著依据')
  }
  for (const item of entries.values()) {
    check(['book','topic','concept','overview'].includes(item.kind) && item.title.trim() &&
      item.bookIds.every(id => books.has(id)), '条目来源错误')
    check(item.related.every(id => id !== item.id && entries.get(id)?.related.includes(item.id)), '关联缺少反向链接')
    check(item.locations.every(loc => blocks.get(loc.chapterId)?.has(loc.blockId)), '正文位置无效')
    if (item.kind === 'concept') {
      check('senseIds' in item && item.senseIds.length, '概念缺少词义')
      for (const id of item.senseIds) {
        check(!seenSenses.has(id) && item.bookIds.includes(senses.get(id)?.bookId ?? ''), '词义重复或丢失')
        seenSenses.add(id)
      }
    }
    if (item.kind === 'book') check('steps' in item && item.bookIds.length === 1, '单书笔记归属错误')
    if (item.kind === 'topic') {
      check('findingIds' in item && Array.isArray(item.findingIds), '缺少专题判断索引')
      check(new Set(item.findingIds).size === item.findingIds.length &&
        item.findingIds.every(id => findings.get(id)?.topicId === item.id), '专题判断丢失或重复')
    }
    const lines = item.sections.flatMap(s => s.lines)
    if ('steps' in item) lines.push(...item.steps, ...item.frameworks)
    for (const line of lines) {
      check(line.text.trim() && line.citations.every(id => refs.has(id)) &&
        (!line.claimIds || line.claimIds.every(id => claims.has(id))), '资料条目引用无效')
      if (line.findingId) {
        const row = findings.get(line.findingId)
        check(row && line.citations.includes(row.leftRef) && line.citations.includes(row.rightRef), '缺少双侧依据')
        // Overviews collect findings across topics. A topic may only display its own.
        if (item.kind === 'topic') check(row.topicId === item.id, '判断与所属专题不符')
        if (line.claimIds) check(line.claimIds.includes(row.left) && line.claimIds.includes(row.right), '判断与两侧命题不符')
      }
    }
  }
  let unresolved = 0
  for (const row of findings.values()) {
    const left = claims.get(row.left), right = claims.get(row.right)
    const topic = entries.get(row.topicId)
    check(['支持', '修正', '冲突', '延伸', '不可比', '未决', '因果', '前提', '辨析'].includes(row.type) &&
      row.explanation.trim() && typeof row.adopted === 'boolean', '对照判断无效')
    check(left && right && left !== right && left.citations.includes(row.leftRef) &&
      right.citations.includes(row.rightRef) && topic?.kind === 'topic' && 'findingIds' in topic && topic.findingIds.includes(row.id),
      '对照判断或证据归属有误')
    check(topic.bookIds.includes(left.bookId) && topic.bookIds.includes(right.bookId), '对照判断超出专题书目')
    if (row.type === '未决') {
      unresolved++
      check(!row.adopted, '未决判断不能标为已采用')
    }
    if (left.bookId !== right.bookId) check(!['因果','前提','辨析'].includes(row.type), '跨书关系类型错误')
  }
  const counts = data.coverage
  const across = data.findings.filter(row => row.type !== '未决' &&
    claims.get(row.left)!.bookId !== claims.get(row.right)!.bookId)
  check(Object.values(counts).every(n => Number.isSafeInteger(n) && n >= 0) &&
    counts.complete === [...claims.values()].filter(c => c.core).length &&
    counts.complete <= counts.core && counts.written <= counts.complete && counts.checked <= counts.complete &&
    counts.findings === across.length && counts.bilateral === across.length && counts.processed === seenSenses.size &&
    counts.processed <= counts.candidates && counts.unresolved >= unresolved, '统计无效')
}
