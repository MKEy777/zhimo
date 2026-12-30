// Synthetic, deliberately small responses for requests which passed through
// Pi and the local OpenAI-compatible HTTP fixture in commission.test.ts.
interface Card { id: string; refs: string[]; bookId: string; proposition: string }
interface Payload {
  files?: { id: string; title: string }[]
  passages?: { block: number; text: string }[]
  rows?: { refs: string[] }[]
  evidence?: { ref: string }[]
  entries?: { seed?: { id: string; title: string; definition: string; refs: string[] } }[]
  operation?: string
  chapters: { id: string }[]
  claims: Card[]
  concepts: Card[]
  section: { title: string; claimIds: string[] }
  relations: { id: string; explanation: string; leftRef: string; rightRef: string }[]
}

export function deepReply(raw: Record<string, unknown>) {
  const input = raw as unknown as Payload
  if (input.files) {
    return { title: '提问与练习', question: '何时需要请教？',
      books: input.files.map(({ id, title }) => ({ bookId: id, title, author: '原作者', scope: 'full',
        role: '核对学习的条件', sourceIds: [id] })),
      sections: [{ title: '提问的条件', question: '先找出什么问题？' },
        { title: '检验理解', question: '怎样检验自己已经学会？' }],
    }
  }
  if (input.passages && !input.operation) {
    const { text, block } = input.passages[0]
    return { summary: text, claims: [{ topic: text.startsWith('提问') ? '提问' : '练习', proposition: text,
      argument: '先找出疑问，才能检查理解。', scope: '本段', voice: 'author', core: true,
      anchors: [{ block, quote: text }] }],
    terms: [{ title: '学习', definition: text, claim: 1 }] }
  }
  if (!input.operation && input.rows) return { summary: '找出不懂的地方再试一次。', refs: input.rows.flatMap(row => row.refs) }
  if (!input.operation && input.evidence) {
    const refs = input.evidence.map(row => row.ref)
    return { thesis: '提问有条件。', overview: '先定位问题。', argumentSpine: ['发现问题', '检查理解'],
      notes: Array.from({ length: 6 }, () => ({ text: '确认问题所在。', refs })) }
  }
  switch (input.operation) {
    case 'note-omissions':
      return { missing: [] }
    case 'note-core':
      return { rows: input.rows!.map((_, i) => ({ n: i + 1, premises: ['学习中遇到困难。'],
        argument: '辨别具体困惑才便于核对理解。', scope: '求学遇到疑问时', inferred: true,
        method: '先指出疑问，再试着解释做法。' })) }
    case 'note-review':
      return { decisions: input.rows!.map((_, i) => ({ n: i + 1, accept: true })) }
    case 'cluster-sense':
    case 'cluster-issue':
      return { groups: [{ title: '理解与练习', items: (raw.items as { n: number }[]).map(row => row.n) }] }
    case 'sense-synthesis':
      return { synthesis: '从疑问到练习。', common: '检查自己学会了什么。', difference: '发现疑问和解题检验的区别。' }
    case 'global-compare':
      return { relations: [{ left: 1, right: 2, leftQuote: 1, rightQuote: 1,
        type: '延伸', explanation: '一处讲发现问题，另一处讲检验理解。' }],
        independent: input.rows!.slice(2).map((_, i) => i + 3), open: [] }
    case 'global-review':
      return { decisions: [{ n: 1, accept: true }] }
    case 'lexicon':
      return { concepts: input.entries!.flatMap(({ seed }) => seed ? [{ ...seed, seedId: seed.id, aliases: [],
        example: '假设小明有一道题做错了。', distinction: '这里讨论学习者的判断。' }] : []) }
    case 'layout':
      return { chapters: [{ title: '提问', question: '什么地方卡住了？', mechanism: '发现问题' },
        { title: '练习', question: '怎样确认理解？', mechanism: '检验结果' }] }
    case 'allocate':
      return { chapters: input.claims.map(claim => input.chapters[claim.proposition.startsWith('提问') ? 0 : 1].id) }
    case 'compare': {
      const [left, right] = input.claims
      if (!right) return { relations: [] }
      return { relations: [{ left: left.id, right: right.id, leftRef: left.refs[0], rightRef: right.refs[0],
        fromConcept: input.concepts.find(c => c.bookId === left.bookId)?.id,
        toConcept: input.concepts.find(c => c.bookId === right.bookId)?.id,
        type: '延伸', explanation: '一处讲发现问题，另一处讲检验理解。' }] }
    }
    case 'write': {
      const refs = input.claims.flatMap(c => c.refs)
      return { title: input.section.title, rows: [
        { kind: 'p', purpose: 'lead', text: '学习中怎样发现自己的疑问？', refs },
        ...input.claims.filter(c => input.section.claimIds.includes(c.id)).map(c => ({
          kind: 'p', purpose: 'argument', text: c.proposition, claimIds: [c.id], refs: c.refs })),
        ...input.relations.map(r => ({ kind: 'p', purpose: 'comparison', text: r.explanation,
          refs: [r.leftRef, r.rightRef], relationIds: [r.id] })),
        { kind: 'p', purpose: 'example', text: '假设小明重做了一遍题。' },
        { kind: 'p', purpose: 'bridge', text: '现在试着解释自己的做法。' },
      ] }
    }
    case 'review':
    case 'audit':
      return { issues: [] }
    default:
      return 'unexpected input'
  }
}
