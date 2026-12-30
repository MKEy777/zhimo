import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { projectTools } from '../server/agent/mcp/tools.js'
import type { Workbench } from '../server/contract.js'
import { GroupMapCache } from '../server/reading-agent/map.js'
import { createPrivacyTracker } from '../server/reading-agent/privacy.js'
import {
  RESEARCH_NOTICE,
  RESEARCH_TOOL_NAMES,
  readResearchEntry,
  researchReadingTools,
  searchResearchMaterials,
  traceResearchFinding,
} from '../server/reading-agent/research.js'
import { verifyCitationInBundle, createReadingSearchEngine } from '../server/reading-agent/search.js'
import { analyzeTurnIntents } from '../server/reading-agent/selection.js'
import { loadReadingSkills } from '../server/reading-agent/skills.js'
import { buildP6ReadingTools } from '../server/reading-agent/tools.js'
import { sampleBundle } from '../server/sample.js'
import type { ResearchArchive } from '../shared/archive.js'
import type { ReadingBundle } from '../shared/types.js'

const SECRET = 'FOREIGN-ARCHIVE-SECRET'
const ARCHIVE_QUOTE = 'ARCHIVE-ONLY-QUOTE'
const PRIMARY_QUOTE = '假舟楫者，非能水也，而绝江河。'

function archiveBundle(): ReadingBundle {
  const bundle = sampleBundle()
  bundle.group.format = 'reader'
  bundle.group.hasResearch = true
  const citations = Object.fromEntries(['boat', 'help', 'ask', 'steps'].map(id => [id, bundle.group.citations[id]]))
  const claims = [
    { id: 'c-boat', bookId: 'xun', core: true, citations: ['boat'], proposition: '借舟楫可以渡过原本不能游过的江河。' },
    { id: 'c-ask', bookId: 'han', core: true, citations: ['ask'], proposition: '老师的职责包括解惑。' },
    { id: 'c-steps', bookId: 'xun', core: true, citations: ['steps'], proposition: '远路来自跬步的积累。' },
    { id: 'c-foreign', bookId: 'other-group-book', core: false, citations: ['foreign-cite'], proposition: SECRET + '命题' },
  ]
  const pending = Array.from({ length: 12 }, (_, index) => ({ text: `待核要点 ${index} 仍须回看劝学`, citations: ['boat'] }))
  const archive: ResearchArchive = {
    version: 1,
    claims,
    entries: [
      {
        id: 'note-xun', kind: 'book', title: '劝学笔记', bookIds: ['xun'], related: ['topic-help', 'note-foreign'],
        locations: [{ chapterId: 'borrow', blockId: 'boat' }, { chapterId: 'missing', blockId: 'none' }],
        sections: [
          { title: '核心主张', lines: [
            { text: '善假于物让人到达单凭自身到不了的地方。', citations: ['help', 'missing-cite', 'foreign-cite'], claimIds: ['c-boat', 'c-foreign'] },
            { text: '积跬步说明借力之后仍要自己走。', citations: ['steps'], claimIds: ['c-steps'] },
          ] },
          { title: '未决', lines: pending },
        ],
        steps: [{ text: '先看手边可以借助的工具。', citations: ['boat'], claimIds: ['c-boat'] }],
        frameworks: [{ name: '借力再自试', text: '指出障碍后换一道相似的题独立做一次。', citations: ['steps'], claimIds: ['c-steps'] }],
      },
      {
        id: 'concept-help', kind: 'concept', title: '借助与请教', bookIds: ['xun', 'han'], senseIds: ['use', 'solve', 'outside-sense'],
        related: ['note-xun', 'topic-help'], locations: [],
        sections: [{ title: '书别定义', lines: [{ text: '荀子的借助是假于物，韩愈的请教是解惑。', citations: ['help', 'ask'] }] }],
      },
      {
        id: 'topic-help', kind: 'topic', title: '借力之后谁来解惑', bookIds: ['xun', 'han'], findingIds: ['f-help', 'f-foreign'],
        related: ['note-xun', 'concept-help'], locations: [],
        sections: [{ title: '综合判断', lines: [{
          text: '延伸 · 借外物与请教解决的是不同的卡点。', citations: ['boat', 'ask'], claimIds: ['c-boat', 'c-ask'], findingId: 'f-help',
        }, {
          text: '隐藏对照不该被带出来。', citations: ['boat'], findingId: 'f-foreign',
        }] }],
      },
      {
        id: 'summary', kind: 'overview', title: '研究总览', bookIds: ['xun', 'han'], related: [], locations: [],
        sections: [{ title: '贯穿问题', lines: [{ text: '自学为何仍要请教。' + '长'.repeat(2000), citations: [] }] }],
      },
      ...Array.from({ length: 9 }, (_, index) => ({
        id: 'overview-' + index, kind: 'overview' as const, title: `总览条目 ${index}`, bookIds: ['xun', 'han'], related: [], locations: [],
        sections: [{ title: '摘要', lines: [{ text: `总览分页 ${index}`, citations: [] }] }],
      })),
      {
        id: 'note-foreign', kind: 'book', title: '另一书组的秘密笔记', bookIds: ['other-group-book'], related: [], locations: [],
        sections: [{ title: '秘密', lines: [{ text: SECRET + '借力不应出现', citations: ['foreign-cite'] }] }],
        steps: [], frameworks: [],
      },
    ],
    findings: [
      {
        id: 'f-help', left: 'c-boat', right: 'c-ask', leftRef: 'boat', rightRef: 'ask', type: '延伸',
        explanation: '借外物改变可达之处，请教则把卡住的疑问变成可指认的动作。', topicId: 'topic-help', adopted: true,
      },
      {
        id: 'f-foreign', left: 'c-foreign', right: 'c-ask', leftRef: 'foreign-cite', rightRef: 'ask', type: '冲突',
        explanation: SECRET + '对照', topicId: 'topic-help', adopted: false,
      },
    ],
    citations: {
      ...citations,
      'foreign-cite': { id: 'foreign-cite', bookId: 'other-group-book', label: SECRET + '标签', quote: SECRET + '引文', sourceId: 'foreign-source', block: 0, offset: 0 },
      'archive-only': { id: 'archive-only', bookId: 'xun', label: '只在整理稿', quote: ARCHIVE_QUOTE, sourceId: 'learning-xunzi', block: 2, offset: 0 },
    },
    coverage: { core: 3, complete: 3, written: 1, checked: 2, candidates: 2, processed: 2, findings: 1, bilateral: 1, unresolved: 0 },
  }
  bundle.researchArchive = archive
  return bundle
}

function assertUnverified(value: unknown) {
  if (Array.isArray(value)) {
    for (const item of value) assertUnverified(item)
    return
  }
  if (!value || typeof value !== 'object') return
  assert.equal('quote' in value, false)
  for (const nested of Object.values(value)) assertUnverified(nested)
}

async function call(tool: ToolDefinition, args: object) {
  const result = await tool.execute(tool.name, args, AbortSignal.timeout(2000), undefined, {} as never)
  const text = result.content.find(part => part.type === 'text')?.text ?? ''
  return { error: Boolean(result.isError), text, json: result.isError ? undefined : JSON.parse(text) as Record<string, unknown> }
}

test('研究资料只分页读取当前书组，而且不会把整理稿当成已核验原文', async () => {
  const bundle = archiveBundle()
  const searched = searchResearchMaterials(bundle, { query: '解惑', page: 1, pageSize: 4 })
  assert.equal(searched.ok, true)
  if (!searched.ok) return
  const payload = searched.value as { items: { id: string; kind: string; verified: boolean; preview: string }[]; total: number; verified: boolean }
  assert.equal(payload.verified, false)
  assert.ok(payload.items.some(item => item.id === 'concept-help'))
  assert.ok(payload.items.some(item => item.id === 'f-help'))
  assert.equal(payload.items.some(item => item.id === 'note-foreign' || item.id === 'f-foreign'), false)
  assert.doesNotMatch(JSON.stringify(payload), /FOREIGN-ARCHIVE-SECRET|ARCHIVE-ONLY-QUOTE/)
  assertUnverified(payload)
  for (const item of payload.items) assert.equal(item.verified, false)

  const overview = searchResearchMaterials(bundle, { query: '自学为何仍要请教', kind: 'overview' })
  assert.equal(overview.ok, true)
  if (!overview.ok) return
  const preview = (overview.value as { items: { preview: string }[] }).items[0].preview
  assert.ok(preview.length <= 181)
  assert.ok(preview.endsWith('…'))

  const pages = [1, 2, 3].map(page => searchResearchMaterials(bundle, { query: '总览', kind: 'overview', page, pageSize: 4 }))
  const ids = pages.map(page => {
    assert.equal(page.ok, true)
    if (!page.ok) return []
    const body = page.value as { items: { id: string }[]; total: number; pageSize: number }
    assert.equal(body.pageSize, 4)
    assert.ok(body.total >= 10)
    assert.ok(body.items.length <= 4)
    return body.items.map(item => item.id)
  })
  assert.equal(new Set(ids.flat()).size, ids.flat().length)
  assert.deepEqual(ids[0], ids[0].slice().sort())

  const note = readResearchEntry(bundle, 'book', 'note-xun', 1, 8)
  assert.equal(note.ok, true)
  if (!note.ok) return
  const noteBody = note.value as unknown as { items: { text: string; references: { citationId: string; verified: boolean; unavailable?: boolean; label?: string; quote?: string }[] }[]; total: number; related: string[]; locations: unknown[] }
  assert.equal(noteBody.total, 16)
  assert.equal(noteBody.items.length, 8)
  assert.deepEqual(noteBody.related, ['topic-help'])
  assert.equal(noteBody.locations.length, 1)
  const firstRefs = noteBody.items[0].references
  assert.equal(firstRefs.find(item => item.citationId === 'help')?.verified, false)
  assert.equal(firstRefs.find(item => item.citationId === 'help')?.label, bundle.group.citations.help.label)
  assert.equal(firstRefs.find(item => item.citationId === 'missing-cite')?.unavailable, true)
  assert.equal(firstRefs.some(item => item.citationId === 'foreign-cite'), true)
  assert.equal(firstRefs.find(item => item.citationId === 'foreign-cite')?.unavailable, true)
  assert.doesNotMatch(JSON.stringify(noteBody), new RegExp(SECRET + '|' + ARCHIVE_QUOTE + '|' + PRIMARY_QUOTE))
  const next = readResearchEntry(bundle, 'book', 'note-xun', 2, 8)
  assert.equal(next.ok, true)
  if (!next.ok) return
  const nextTexts = (next.value as { items: { text: string }[] }).items.map(item => item.text)
  assert.equal(nextTexts.some(text => noteBody.items.some(item => item.text === text)), false)

  assert.match(readResearchEntry(bundle, 'book', 'concept-help').ok ? '' : (readResearchEntry(bundle, 'book', 'concept-help') as { message: string }).message, /read_concept_synthesis/)
  const concept = readResearchEntry(bundle, 'concept', 'concept-help')
  assert.equal(concept.ok, true)
  if (concept.ok) assert.deepEqual((concept.value as unknown as { senseIds: string[] }).senseIds, ['use', 'solve'])
  const topic = readResearchEntry(bundle, 'topic', 'topic-help')
  assert.equal(topic.ok, true)
  if (topic.ok) {
    const body = topic.value as unknown as { findingIds: string[]; items: { findingId?: string }[] }
    assert.deepEqual(body.findingIds, ['f-help'])
    assert.equal(body.items.some(item => item.findingId === 'f-foreign'), false)
  }
  assert.match((readResearchEntry(bundle, 'book', 'note-foreign') as { message: string }).message, /没有这条记录/)
  assert.doesNotMatch((readResearchEntry(bundle, 'book', 'note-foreign') as { message: string }).message, /FOREIGN/)

  const traced = traceResearchFinding(bundle, 'f-help')
  assert.equal(traced.ok, true)
  if (!traced.ok) return
  const finding = traced.value as {
    verified: boolean
    finding: { adopted: boolean; verified: boolean }
    left: { proposition: string; reference: { citationId: string; verified: boolean; label?: string } }
    right: { reference: { citationId: string } }
  }
  assert.equal(finding.verified, false)
  assert.equal(finding.finding.verified, false)
  assert.equal(finding.finding.adopted, true)
  assert.equal(finding.left.reference.citationId, 'boat')
  assert.equal(finding.left.reference.verified, false)
  assert.equal(finding.left.reference.label, bundle.group.citations.boat.label)
  assert.equal(finding.right.reference.citationId, 'ask')
  assert.match(finding.left.proposition, /舟楫/)
  assert.doesNotMatch(JSON.stringify(finding), new RegExp(PRIMARY_QUOTE + '|' + SECRET))
  assert.match(traceResearchFinding(bundle, 'f-foreign').ok ? '' : (traceResearchFinding(bundle, 'f-foreign') as { message: string }).message, /没有这条对照/)
  assert.match(traceResearchFinding(bundle, 'note-xun').ok ? '' : (traceResearchFinding(bundle, 'note-xun') as { message: string }).message, /不是对照判断/)
  assert.equal(verifyCitationInBundle(bundle, { citationId: 'boat' }).verified, true)
  assert.match(searchResearchMaterials(bundle, { query: '解惑', bookId: 'other-group-book' }).ok ? '' : '只能查阅当前书组', /只能查阅当前书组/)

  const report = archiveBundle()
  report.group.format = 'report'
  const hidden = searchResearchMaterials(report, { query: '解惑' })
  assert.equal(hidden.ok, true)
  if (hidden.ok) assert.equal((hidden.value as { available: boolean }).available, false)
  const bare = sampleBundle()
  const absent = searchResearchMaterials(bare, { query: '解惑' })
  assert.equal(absent.ok, true)
  if (absent.ok) assert.equal((absent.value as { available: boolean; notice: string }).notice, '当前书组没有研究资料。')
})

test('API 与 Codex 都只在查阅开启时暴露五个研究资料工具', async t => {
  const bundle = archiveBundle()
  const db = new DatabaseSync(':memory:')
  const search = createReadingSearchEngine()
  t.after(async () => {
    await search.close()
    db.close()
  })
  const offered = new Set<string>()
  let lookup = true
  const seen: string[] = []
  const other = sampleBundle()
  other.group.id = 'other'
  other.group.title = SECRET
  const api = buildP6ReadingTools({
    db, dataDir: '', bundle, getBundle: id => {
      seen.push(id)
      return id === bundle.group.id ? bundle : other
    },
    threadId: 'thread', assistantMessageId: 'message', requestId: 'request', secretKey: '',
    selection: { parts: [] }, intents: analyzeTurnIntents({ question: '看看研究资料', intent: 'ask' }),
    effectiveLookup: true, includePosition: false, includePreferences: false, lookupEnabled: () => lookup,
    notePermission: { disabled: true, canSearch: false, attachedIds: new Set(), attachedNotes: [] },
    privacyTracker: createPrivacyTracker([]), searchEngine: search, mapCache: new GroupMapCache(),
    refs: () => [], offered, send() {},
  })
  assert.deepEqual(api.tools.map(tool => tool.name), [...RESEARCH_TOOL_NAMES])
  const found = await call(api.tools[0], { query: '解惑', pageSize: 8 })
  assert.equal(found.error, false)
  assert.equal((found.json?.items as { verified: boolean }[]).every(item => item.verified === false), true)
  assert.doesNotMatch(found.text, new RegExp(SECRET))
  assert.deepEqual(seen, [bundle.group.id])
  assert.equal(offered.size, 0)
  assert.equal(api.verifiedCitations.size, 0)
  const traced = await call(api.tools.find(tool => tool.name === 'trace_finding')!, { id: 'f-help' })
  assert.equal(traced.json?.verified, false)
  assert.equal(api.verifiedCitations.size, 0)
  lookup = false
  const closed = await call(api.tools[0], { query: '解惑' })
  assert.equal(closed.error, true)
  assert.match(closed.text, /关闭查阅/)
  const disabled = buildP6ReadingTools({
    db, dataDir: '', bundle, getBundle: id => id === bundle.group.id ? bundle : undefined,
    threadId: 'thread', assistantMessageId: 'message', requestId: 'request', secretKey: '',
    selection: { parts: [] }, intents: analyzeTurnIntents({ question: '看看研究资料', intent: 'ask' }),
    effectiveLookup: false, includePosition: false, includePreferences: false, lookupEnabled: () => false,
    notePermission: { disabled: true, canSearch: false, attachedIds: new Set(), attachedNotes: [] },
    privacyTracker: createPrivacyTracker([]), searchEngine: search, mapCache: new GroupMapCache(),
    refs: () => [], offered: new Set(), send() {},
  })
  assert.equal(disabled.tools.some(tool => RESEARCH_TOOL_NAMES.includes(tool.name as typeof RESEARCH_TOOL_NAMES[number])), false)

  const removed = researchReadingTools({ groupId: bundle.group.id, getBundle: () => other, lookupEnabled: () => true })
  const blocked = await call(removed[0], { query: '解惑' })
  assert.equal(blocked.error, true)
  assert.match(blocked.text, /已移除/)
  assert.doesNotMatch(blocked.text, new RegExp(SECRET))

  let codexLookup = true
  const library = {
    db, dataDir: '', getBundle: (id: string) => id === bundle.group.id ? bundle : undefined,
    lookup: () => codexLookup, workbench: {} as Workbench, searchEngine: search, mapCache: new GroupMapCache(),
  }
  const session = { id: 'session', title: '', kind: 'reading' as const, scope: bundle.group.id, thread: null, anchor: null, revision: 0, draft: '' }
  const access = projectTools({ db, library, session, request: 'request', save() { throw new Error('unexpected') } })
  for (const name of RESEARCH_TOOL_NAMES) assert.ok(access.tools.some(tool => tool.name === name))
  assert.match(access.instructions, /search_research/)
  assert.match(access.instructions, /verify_citation/)
  const codexSearch = await access.tools.find(tool => tool.name === 'search_research')!.execute({ query: '解惑', bookId: 'xun' }, AbortSignal.timeout(2000)) as { items: { id: string }[] }
  assert.ok(codexSearch.items.some(item => item.id === 'f-help'))
  assert.equal(codexSearch.items.some(item => item.id === 'note-xun'), false)
  await assert.rejects(() => access.tools.find(tool => tool.name === 'trace_finding')!.execute({ id: 'f-foreign' }, AbortSignal.timeout(2000)), /没有这条对照/)
  const shelf = projectTools({ db, library, session: { ...session, kind: 'shelf', scope: '' }, request: 'request', save() { throw new Error('unexpected') } })
  assert.deepEqual(shelf.tools.map(tool => tool.name), ['list_groups'])
  codexLookup = false
  const denied = projectTools({ db, library, session, request: 'request', save() { throw new Error('unexpected') } })
  assert.deepEqual(denied.tools, [])
  assert.match(denied.instructions, /关闭查阅/)

  const skill = loadReadingSkills().get('close-reading')
  assert.match(skill?.body ?? '', /search_research/)
  assert.match(skill?.body ?? '', /read_book_note/)
  assert.match(skill?.body ?? '', /trace_finding/)
  assert.match(skill?.description ?? '', /研究整理稿/)
  assert.match(RESEARCH_NOTICE, /verify_citation/)
})
