import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import Fastify from 'fastify'
import { registerReader } from '../server/reader.js'
import { sampleBundle } from '../server/sample.js'
import { agentPreferences } from '../server/agent/preferences.js'
import { threadHistory } from '../server/agent/history.js'
import { readingTools } from '../server/agent/reading-tools.js'
import {
  createAnnotation,
  getAnnotation,
  listAnnotations,
  noteSearchRows,
  registerAnnotations,
  trashAnnotation,
  updateAnnotation,
} from '../server/annotations/index.js'
import { registerSearch } from '../server/search/index.js'
import {
  WORKBENCH_TABLES,
  ensureWorkbenchTables,
  installPersonalConcepts,
  registerWorkbench,
} from '../server/workbench/index.js'
import { relationships } from '../web/graph-scope.js'
import type { ReadingBundle } from '../shared/types.js'
import type { AgentAction, Artifact, PreferenceEntry } from '../shared/workbench.js'
import type { SearchResponse } from '../shared/search.js'

const clientOperations = new Map<string, string>()
function clientOp(label: string): string {
  const existing = clientOperations.get(label)
  if (existing) return existing
  const id = randomUUID()
  clientOperations.set(label, id)
  return id
}

function createSecondBundle(id = 'group-b'): ReadingBundle {
  const base = sampleBundle()
  base.group.id = id
  base.group.title = '测试书组二'
  base.group.sample = false
  base.group.chapters[0].blocks[0].text = '测试𠮷字符与组合e\u0301以及跨段测试文本。'
  base.group.chapters[0].blocks[0].terms = []
  base.group.chapters[0].blocks[0].citations = []
  base.sources[0].blocks[0].page = 1
  base.sources[0].blocks[1].page = 2
  base.sources[1].blocks[0].href = 'OEBPS/ch1.xhtml'
  base.sources[1].blocks[0].cfi = 'epubcfi(/6/2!/4/2)'
  return base
}

function setupApp(bundles: ReadingBundle[] = [sampleBundle(), createSecondBundle()]) {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys=ON;')
  const app = Fastify()
  const getBundle = registerReader(app, db, bundles)
  registerAnnotations(app, db, getBundle)
  const workbench = registerWorkbench(app, db, getBundle)
  for (const bundle of bundles) workbench.install(bundle)
  return { db, app, getBundle, workbench, bundles }
}

test('ensureWorkbenchTables and installPersonalConcepts are legacy-safe and table columns are backup-safe', () => {
  const db = new DatabaseSync(':memory:')
  try {
    const bundle = sampleBundle()
    const publishedCount = bundle.group.concepts.length

    // Legacy DB without workbench tables: safe even inside a caller transaction.
    db.exec('BEGIN IMMEDIATE')
    assert.doesNotThrow(() => installPersonalConcepts(db, bundle))
    db.exec('COMMIT')
    assert.equal(bundle.group.concepts.length, publishedCount)

    // Ensure tables idempotently and verify schema expectations.
    ensureWorkbenchTables(db)
    ensureWorkbenchTables(db)

    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all()
      .map(row => String(row.name))

    for (const expected of WORKBENCH_TABLES) {
      assert.ok(tables.includes(expected), `missing table ${expected}`)
    }
    assert.ok(tables.includes('agent_artifact'))

    const artifactCols = db.prepare('PRAGMA table_info("agent_artifact")').all().map(r => String(r.name))
    assert.ok(artifactCols.includes('group_id'))
    assert.ok(artifactCols.includes('id'))
    assert.ok(artifactCols.includes('thread_id'))
    assert.ok(artifactCols.includes('message_id'))

    const sensitive = /(?:secret|password|credential|api_?key|ciphertext|auth_?header|access_?token|refresh_?token)/i
    for (const table of WORKBENCH_TABLES) {
      const cols = db.prepare(`PRAGMA table_info("${table}")`).all().map(r => String(r.name))
      for (const col of cols) {
        assert.ok(!sensitive.test(col), `sensitive column ${table}.${col}`)
      }
    }
  } finally {
    db.close()
  }
})

test('preferences support group default, global sharing, legacy agent_preferences bidirectional sync, conflicts, and secret guard', async t => {
  const { db, app, workbench } = setupApp()
  t.after(async () => {
    await app.close()
    db.close()
  })

  // 1. Compatible with initial DB where agent_preferences table does not exist yet.
  const emptyRes = await app.inject({ method: 'GET', url: '/api/groups/learning/preferences' })
  assert.equal(emptyRes.statusCode, 200)
  assert.deepEqual(emptyRes.json(), [])

  // Unknown group -> 404
  const unknownRes = await app.inject({ method: 'GET', url: '/api/groups/missing/preferences' })
  assert.equal(unknownRes.statusCode, 404)

  // 2. Default scope is 'group'; group isolation holds while global is shared.
  const createGroupRes = await app.inject({
    method: 'POST',
    url: '/api/groups/learning/preferences',
    payload: { text: '回答时先给核心结论' },
  })
  assert.equal(createGroupRes.statusCode, 201)
  const groupPref = createGroupRes.json() as PreferenceEntry
  assert.equal(groupPref.scope, 'group')
  assert.equal(groupPref.enabled, true)
  assert.equal(groupPref.revision, 1)

  const createGlobalRes = await app.inject({
    method: 'POST',
    url: '/api/groups/learning/preferences',
    payload: { text: '所有书组都附带原文出处', scope: 'global' },
  })
  assert.equal(createGlobalRes.statusCode, 201)
  const globalPref = createGlobalRes.json() as PreferenceEntry
  assert.equal(globalPref.scope, 'global')

  // learning sees group pref first, then global pref.
  const listA = (await app.inject({ method: 'GET', url: '/api/groups/learning/preferences' })).json() as PreferenceEntry[]
  assert.equal(listA.length, 2)
  assert.equal(listA[0].id, groupPref.id)
  assert.equal(listA[1].id, globalPref.id)

  // group-b sees only global pref, and cannot PATCH or DELETE learning's group pref.
  const listB = (await app.inject({ method: 'GET', url: '/api/groups/group-b/preferences' })).json() as PreferenceEntry[]
  assert.equal(listB.length, 1)
  assert.equal(listB[0].id, globalPref.id)

  const crossPatch = await app.inject({
    method: 'PATCH',
    url: `/api/groups/group-b/preferences/${groupPref.id}`,
    payload: { revision: 1, text: '越权修改' },
  })
  assert.equal(crossPatch.statusCode, 404)

  const crossDelete = await app.inject({
    method: 'DELETE',
    url: `/api/groups/group-b/preferences/${groupPref.id}?revision=1`,
  })
  assert.equal(crossDelete.statusCode, 404)

  // 3. Raw secret rejected.
  const secretPref = await app.inject({
    method: 'POST',
    url: '/api/groups/learning/preferences',
    payload: { text: '用 sk-proj-1234567890abcdef123456 调用', scope: 'group' },
  })
  assert.equal(secretPref.statusCode, 422)

  // 4. Legacy agent_preferences table appears and syncs bidirectionally.
  const legacyPrefs = agentPreferences(db)
  legacyPrefs.save({ style: 'example', lookup: true, memory: 'manual', instructions: '遇到术语先给白话解释' })

  const afterLegacy = workbench.preferences('learning')
  const inherited = afterLegacy.find(entry => entry.text === '遇到术语先给白话解释')
  assert.ok(inherited, 'legacy instructions should be inherited as editable global preference')
  assert.equal(inherited.scope, 'global')
  assert.equal(inherited.enabled, true)

  // Editing inherited preference syncs back to agent_preferences while preserving style/memory/lookup.
  const patchInherited = await app.inject({
    method: 'PATCH',
    url: `/api/groups/learning/preferences/${inherited.id}`,
    payload: { revision: inherited.revision, text: '遇到术语先给生活例子' },
  })
  assert.equal(patchInherited.statusCode, 200)
  const patchedEntry = patchInherited.json() as PreferenceEntry
  assert.equal(patchedEntry.revision, inherited.revision + 1)
  assert.deepEqual(legacyPrefs.info(), {
    style: 'example',
    lookup: true,
    memory: 'manual',
    instructions: '遇到术语先给生活例子',
  })

  // Disabling inherited preference clears legacy instructions without deleting P6 entry.
  const disableRes = await app.inject({
    method: 'PATCH',
    url: `/api/groups/learning/preferences/${inherited.id}`,
    payload: { revision: patchedEntry.revision, enabled: false },
  })
  assert.equal(disableRes.statusCode, 200)
  const disabledEntry = disableRes.json() as PreferenceEntry
  assert.equal(disabledEntry.enabled, false)
  assert.equal(legacyPrefs.info().instructions, '')
  const stillVisible = workbench.preferences('learning').find(e => e.id === inherited.id)
  assert.ok(stillVisible && stillVisible.enabled === false)

  // Re-enabling restores legacy instructions.
  const enableRes = await app.inject({
    method: 'PATCH',
    url: `/api/groups/learning/preferences/${inherited.id}`,
    payload: { revision: disabledEntry.revision, enabled: true },
  })
  assert.equal(enableRes.statusCode, 200)
  const enabledEntry = enableRes.json() as PreferenceEntry
  assert.equal(legacyPrefs.info().instructions, '遇到术语先给生活例子')

  // External edit via Agent A bumps revision and causes stale PATCH to return 409.
  legacyPrefs.save({ style: 'steps', lookup: true, memory: 'auto', instructions: '外部设置页新偏好' })
  const stalePatch = await app.inject({
    method: 'PATCH',
    url: `/api/groups/learning/preferences/${inherited.id}`,
    payload: { revision: enabledEntry.revision, text: '过时覆盖' },
  })
  assert.equal(stalePatch.statusCode, 409)
  const refreshed = workbench.preferences('learning').find(e => e.id === inherited.id)!
  assert.equal(refreshed.text, '外部设置页新偏好')
  assert.equal(refreshed.revision, enabledEntry.revision + 1)

  // Deleting inherited preference clears legacy instructions and stays deleted.
  const delStale = await app.inject({
    method: 'DELETE',
    url: `/api/groups/learning/preferences/${inherited.id}?revision=${refreshed.revision - 1}`,
  })
  assert.equal(delStale.statusCode, 409)

  const delOk = await app.inject({
    method: 'DELETE',
    url: `/api/groups/learning/preferences/${inherited.id}?revision=${refreshed.revision}`,
  })
  assert.equal(delOk.statusCode, 200)
  assert.deepEqual(delOk.json(), { ok: true })
  assert.equal(legacyPrefs.info().instructions, '')
  assert.equal(workbench.preferences('learning').find(e => e.id === inherited.id), undefined)
})

test('artifacts validate all content kinds, resources, citations, ranges, secrets, and support one-click Markdown creation', async t => {
  const { db, app, workbench, bundles } = setupApp()
  t.after(async () => {
    await app.close()
    db.close()
  })

  const bundleA = bundles[0]
  const bundleB = bundles[1]

  // Create ordinary, private, and trashed notes in learning for target validation tests.
  const normalNote = createAnnotation(db, bundleA, { kind: 'note', body: '普通笔记' }).item
  const privateNote = createAnnotation(db, bundleA, { kind: 'note', body: '私密笔记', private: true }).item
  const trashedNote = createAnnotation(db, bundleA, { kind: 'note', body: '待删笔记' }).item
  trashAnnotation(db, bundleA, trashedNote.id, { revision: trashedNote.revision })

  // 1. Valid table, math, mermaid, graph, PDF image, EPUB image artifacts.
  const openingText = bundleA.group.chapters[0].blocks[0].text
  const boatText = bundleA.group.chapters[0].blocks[2].text
  const tableArtifact: Artifact = {
    id: 'art-table-1',
    title: '荀子与韩愈观点对比',
    content: {
      kind: 'table',
      columns: ['作者', '核心主张'],
      rows: [
        ['荀子', '善假于物'],
        ['韩愈', '术业有专攻'],
      ],
    },
    citations: ['help', 'teacher'],
    range: {
      parts: [
        { chapterId: 'borrow', blockId: 'opening', from: 0, to: 5, text: openingText.slice(0, 5) },
        { chapterId: 'borrow', blockId: 'boat', from: 0, to: 5, text: boatText.slice(0, 5) },
      ],
    },
  }
  const storedTable = workbench.storeArtifact('learning', 'thread-1', 'msg-1', tableArtifact)
  assert.deepEqual(storedTable, tableArtifact)
  // Idempotent repeat storeArtifact succeeds.
  assert.deepEqual(workbench.storeArtifact('learning', 'thread-1', 'msg-1', tableArtifact), tableArtifact)
  // Conflicting payload with same ID -> 409.
  assert.throws(
    () => workbench.storeArtifact('learning', 'thread-1', 'msg-1', { ...tableArtifact, title: '篡改标题' }),
    (err: unknown) => err instanceof Error && 'status' in err && (err as { status: number }).status === 409,
  )

  // Group isolation on GET /artifacts/:artifactId
  assert.equal((await app.inject({ method: 'GET', url: '/api/groups/learning/artifacts/art-table-1' })).statusCode, 200)
  assert.equal((await app.inject({ method: 'GET', url: '/api/groups/group-b/artifacts/art-table-1' })).statusCode, 404)

  // Math, Mermaid, Graph (with ordinary note target + concept target + citationId)
  workbench.storeArtifact('learning', 'thread-1', 'msg-1', {
    id: 'art-math-1',
    title: '公式推导',
    content: { kind: 'math', text: 'E = mc^2' },
    citations: [],
  })
  workbench.storeArtifact('learning', 'thread-1', 'msg-1', {
    id: 'art-mermaid-1',
    title: '论证流程',
    content: { kind: 'mermaid', text: 'flowchart LR\n  A[发现卡点] --> B[请教专攻者]' },
    citations: ['ask'],
  })
  workbench.storeArtifact('learning', 'thread-1', 'msg-1', {
    id: 'art-graph-1',
    title: '概念关系图',
    content: {
      kind: 'graph',
      graph: {
        nodes: [
          { id: 'n1', label: '善假于物', target: { kind: 'concept', conceptId: 'use' }, citationId: 'help' },
          { id: 'n2', label: '我的笔记', target: { kind: 'note', id: normalNote.id } },
        ],
        edges: [{ from: 'n1', to: 'n2', label: '延伸笔记' }],
      },
    },
    citations: ['help'],
  })

  // PDF page image & EPUB illustration on group-b
  workbench.storeArtifact('group-b', 'thread-b', 'msg-b1', {
    id: 'art-pdf-img',
    title: '原著第 2 页',
    content: { kind: 'image', image: { sourceId: bundleB.sources[0].id, page: 2 } },
    citations: [],
  })
  workbench.storeArtifact('group-b', 'thread-b', 'msg-b1', {
    id: 'art-epub-img',
    title: 'EPUB 插图',
    content: { kind: 'image', image: { sourceId: bundleB.sources[1].id, block: 0, image: 0 } },
    citations: [],
  })

  // 2. Reject invalid artifacts
  const expectInvalid = (groupId: string, bad: unknown, label: string) => {
    assert.throws(
      () => workbench.storeArtifact(groupId, 't-bad', 'm-bad', bad as Artifact),
      (err: unknown) => err instanceof Error && 'status' in err && (err as { status: number }).status === 422,
      `expected 422 for ${label}`,
    )
  }
  expectInvalid('learning', {
    id: 'bad-cite', title: '无效引文', content: { kind: 'markdown', text: '正文' }, citations: ['nonexistent'],
  }, 'invalid citation')
  expectInvalid('learning', {
    id: 'bad-table', title: '列数不齐', content: { kind: 'table', columns: ['A', 'B'], rows: [['仅一列']] }, citations: [],
  }, 'ragged table')
  expectInvalid('learning', {
    id: 'bad-edge', title: '悬空边',
    content: { kind: 'graph', graph: { nodes: [{ id: 'a', label: 'A' }], edges: [{ from: 'a', to: 'missing' }] } },
    citations: [],
  }, 'dangling graph edge')
  expectInvalid('learning', {
    id: 'bad-priv-target', title: '引用私密笔记',
    content: { kind: 'graph', graph: { nodes: [{ id: 'a', label: 'A', target: { kind: 'note', id: privateNote.id } }], edges: [] } },
    citations: [],
  }, 'private note target in graph')
  expectInvalid('learning', {
    id: 'bad-trash-target', title: '引用回收笔记',
    content: { kind: 'graph', graph: { nodes: [{ id: 'a', label: 'A', target: { kind: 'note', id: trashedNote.id } }], edges: [] } },
    citations: [],
  }, 'trashed note target in graph')
  expectInvalid('learning', {
    id: 'bad-pdf-on-plain', title: '无页码原著',
    content: { kind: 'image', image: { sourceId: bundleA.sources[0].id, page: 1 } },
    citations: [],
  }, 'PDF page on non-PDF source')
  expectInvalid('group-b', {
    id: 'bad-pdf-oom', title: '页码越界',
    content: { kind: 'image', image: { sourceId: bundleB.sources[0].id, page: 9 } },
    citations: [],
  }, 'PDF page out of range')
  expectInvalid('group-b', {
    id: 'bad-epub-plain', title: '非EPUB块插图',
    content: { kind: 'image', image: { sourceId: bundleB.sources[0].id, block: 0, image: 0 } },
    citations: [],
  }, 'EPUB image on non-EPUB block')
  expectInvalid('group-b', {
    id: 'bad-surrogate', title: '拆半代理对',
    content: { kind: 'markdown', text: '正文' },
    citations: [],
    range: { parts: [{ chapterId: 'borrow', blockId: 'opening', from: 2, to: 3, text: bundleB.group.chapters[0].blocks[0].text.slice(2, 3) }] },
  }, 'split surrogate pair in range')
  expectInvalid('learning', {
    id: 'bad-order', title: '乱序选区',
    content: { kind: 'markdown', text: '正文' },
    citations: [],
    range: {
      parts: [
        { chapterId: 'borrow', blockId: 'boat', from: 0, to: 4, text: boatText.slice(0, 4) },
        { chapterId: 'borrow', blockId: 'opening', from: 0, to: 4, text: openingText.slice(0, 4) },
      ],
    },
  }, 'out-of-order range')
  expectInvalid('learning', {
    id: 'bad-secret', title: '含密钥',
    content: { kind: 'markdown', text: 'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9' },
    citations: [],
  }, 'raw Bearer token in artifact')

  // 3. Graph artifact dynamically scrubs note target if that note later becomes private!
  updateAnnotation(db, bundleA, normalNote.id, { revision: normalNote.revision, private: true })
  const scrubbedGraph = (await app.inject({ method: 'GET', url: '/api/groups/learning/artifacts/art-graph-1' })).json() as Artifact
  assert.equal(scrubbedGraph.content.kind, 'graph')
  assert.deepEqual(scrubbedGraph.content.graph.nodes.map(node => node.id), ['n1'])
  assert.deepEqual(scrubbedGraph.content.graph.edges, [])

  // 4. POST /api/groups/:id/artifacts creates Markdown artifact from completed assistant message
  const history = threadHistory(db)
  const selection = { profileId: 'primary', thinking: 'off' as const }
  const started = history.start(
    'learning',
    undefined,
    {
      id: 'u-1',
      role: 'user',
      text: '总结一下荀子和韩愈如何看待请教别人？',
      passage: { chapterId: 'borrow', blockId: 'boat', from: 0, to: 6, text: boatText.slice(0, 6) },
    },
    selection,
  )
  // Incomplete turn (assistant IS NULL) -> 404
  const incompleteRes = await app.inject({
    method: 'POST',
    url: '/api/groups/learning/artifacts',
    payload: { threadId: started.id, messageId: 'a-1' },
  })
  assert.equal(incompleteRes.statusCode, 404)

  history.finish(
    'learning',
    started.id,
    started.turnId,
    {
      id: 'a-1',
      role: 'assistant',
      text: '## 借力与请教\n\n荀子强调善假于物，韩愈强调闻道有先后、术业有专攻。',
      citations: ['help', 'teacher', 'stale-cite-ignored'],
    },
    { entries: [], selection },
  )

  // User message ID rejected -> 404; cross-group rejected -> 404
  assert.equal(
    (await app.inject({ method: 'POST', url: '/api/groups/learning/artifacts', payload: { threadId: started.id, messageId: 'u-1' } })).statusCode,
    404,
  )
  assert.equal(
    (await app.inject({ method: 'POST', url: '/api/groups/group-b/artifacts', payload: { threadId: started.id, messageId: 'a-1' } })).statusCode,
    404,
  )

  const createdMsgArt = await app.inject({
    method: 'POST',
    url: '/api/groups/learning/artifacts',
    payload: { threadId: started.id, messageId: 'a-1' },
  })
  assert.equal(createdMsgArt.statusCode, 201)
  const msgArt = createdMsgArt.json() as Artifact
  assert.equal(msgArt.title, '借力与请教')
  assert.equal(msgArt.content.kind, 'markdown')
  assert.deepEqual(msgArt.citations, ['help', 'teacher'])
  assert.equal(msgArt.range?.parts.length, 1)

  // Idempotent repeat POST /artifacts returns 200 and same artifact ID.
  const replayMsgArt = await app.inject({
    method: 'POST',
    url: '/api/groups/learning/artifacts',
    payload: { threadId: started.id, messageId: 'a-1' },
  })
  assert.equal(replayMsgArt.statusCode, 200)
  assert.equal((replayMsgArt.json() as Artifact).id, msgArt.id)

  const rewrite = history.start('learning', started.id, { id: 'u-2', role: 'user', text: '请改写' }, selection)
  history.finish('learning', rewrite.id, rewrite.turnId, {
    id: 'a-2', role: 'assistant', text: '', preview: {
      id: 'preview-2', notes: 0, highlights: 0, terms: 0, range: msgArt.range!,
      paragraphs: [{ text: '借助船只，人就能过河。', citations: ['boat'] }],
    },
  }, { entries: [], selection })
  const savedPreview = await app.inject({
    method: 'POST', url: '/api/groups/learning/artifacts',
    payload: { threadId: started.id, messageId: 'a-2' },
  })
  assert.equal(savedPreview.statusCode, 201)
  assert.match(savedPreview.json().content.text, /借助船只，人就能过河。/)
  assert.deepEqual(savedPreview.json().citations, ['boat'])
  assert.deepEqual(savedPreview.json().range, msgArt.range)
})

test('legacy instructions cannot reuse a deleted revision or import raw credentials', async t => {
  const { db, app, workbench } = setupApp()
  t.after(async () => {
    await app.close()
    db.close()
  })
  const legacy = agentPreferences(db)
  const save = (instructions: string) => legacy.save({
    style: 'steps', lookup: false, memory: 'manual', instructions,
  })
  save('原版偏好')
  const [first] = workbench.preferences('learning')
  const path = `/api/groups/learning/preferences/${first.id}`
  const pending = workbench.change('learning', 'req-legacy-remove:0', {
    kind: 'manage_preferences', id: first.id, revision: first.revision, remove: true,
  })
  const actionPath = `/api/groups/learning/actions/${pending.id}`
  const confirm = await app.inject({
    method: 'POST', url: `${actionPath}/confirm`, payload: { opId: randomUUID() },
  })
  assert.equal(confirm.statusCode, 200)

  save('从旧版设置重建')
  const [reborn] = workbench.preferences('learning')
  assert.ok(reborn.revision > first.revision)
  const stale = await app.inject({
    method: 'PATCH', url: path, payload: { revision: first.revision, text: '陈旧覆盖' },
  })
  assert.equal(stale.statusCode, 409)
  save('')
  assert.deepEqual(workbench.preferences('learning'), [])
  const undo = await app.inject({
    method: 'POST', url: `${actionPath}/undo`, payload: { opId: randomUUID() },
  })
  assert.equal(undo.statusCode, 409)

  save('api_key: synthetic_credential_012345')
  assert.deepEqual(workbench.preferences('learning'), [])
  assert.equal(db.prepare("SELECT 1 FROM workbench_meta WHERE value LIKE '%synthetic_credential%'").get(), undefined)
  assert.equal(legacy.info().style, 'steps')
})

test('saving artifacts to notes (with multi-anchor & artifactIds), appending, and personal concepts with full undo', async t => {
  const { db, app, workbench, bundles } = setupApp()
  t.after(async () => {
    await app.close()
    db.close()
  })

  const bundle = bundles[0]
  const openingText = bundle.group.chapters[0].blocks[0].text
  const boatText = bundle.group.chapters[0].blocks[2].text

  const art = workbench.storeArtifact('learning', 't-save', 'm-save', {
    id: 'art-save-table',
    title: '学习方法对比',
    content: {
      kind: 'table',
      columns: ['典籍', '关键词'],
      rows: [
        ['《劝学》', '善假于物'],
        ['《师说》', '术业有专攻'],
      ],
    },
    citations: ['help', 'teacher'],
    range: {
      parts: [
        { chapterId: 'borrow', blockId: 'opening', from: 0, to: 5, text: openingText.slice(0, 5) },
        { chapterId: 'borrow', blockId: 'boat', from: 0, to: 5, text: boatText.slice(0, 5) },
      ],
    },
  })

  // 1. Save artifact as new note -> passes multi-anchors + artifactIds + offline copy with citations.
  const saveNoteRes = await app.inject({
    method: 'POST',
    url: `/api/groups/learning/artifacts/${art.id}/save`,
    payload: { opId: clientOp('client-op-save-note-1'), as: 'note', title: '我的对比笔记' },
  })
  assert.equal(saveNoteRes.statusCode, 200)
  const noteAction = saveNoteRes.json() as AgentAction
  assert.equal(noteAction.status, 'applied')
  assert.equal(noteAction.canUndo, true)
  assert.equal(noteAction.target?.kind, 'note')
  const savedNoteId = noteAction.target!.kind === 'note' ? noteAction.target.id : ''

  const savedNote = getAnnotation(db, bundle, savedNoteId).item
  assert.ok(savedNote.body.includes('我的对比笔记'))
  assert.ok(savedNote.body.includes('| 典籍 | 关键词 |'))
  assert.ok(savedNote.body.includes('善假于物'))
  assert.ok(savedNote.body.includes('君子生非异也，善假于物也。'))
  assert.deepEqual(savedNote.artifactIds, [art.id])
  assert.equal(savedNote.anchors?.length, 2)

  // Idempotent retry of POST /artifacts/:id/save returns exact same action & does not duplicate note.
  const retrySaveNote = await app.inject({
    method: 'POST',
    url: `/api/groups/learning/artifacts/${art.id}/save`,
    payload: { opId: clientOp('client-op-save-note-1'), as: 'note', title: '我的对比笔记' },
  })
  assert.equal(retrySaveNote.statusCode, 200)
  assert.equal((retrySaveNote.json() as AgentAction).id, noteAction.id)
  assert.equal(listAnnotations(db, bundle).items.length, 1)

  // Reusing same opId with different payload -> 409.
  const conflictSave = await app.inject({
    method: 'POST',
    url: `/api/groups/learning/artifacts/${art.id}/save`,
    payload: { opId: clientOp('client-op-save-note-1'), as: 'concept', title: '不同操作' },
  })
  assert.equal(conflictSave.statusCode, 409)

  // 2. Append second artifact to existing note -> preserves existing artifactIds and appends new one.
  const art2 = workbench.storeArtifact('learning', 't-save', 'm-save-2', {
    id: 'art-save-md-2',
    title: '补充说明',
    content: { kind: 'markdown', text: '录音把隐性节奏问题变成了显性事实。' },
    citations: ['ask'],
  })
  const appendRes = await app.inject({
    method: 'POST',
    url: `/api/groups/learning/artifacts/${art2.id}/save`,
    payload: {
      opId: clientOp('client-op-append-1'),
      as: 'append',
      noteId: savedNote.id,
      revision: savedNote.revision,
    },
  })
  assert.equal(appendRes.statusCode, 200)
  const appendAction = appendRes.json() as AgentAction
  assert.equal(appendAction.status, 'applied')
  assert.equal(appendAction.canUndo, true)

  // Retry append with SAME opId even though note revision already bumped -> idempotent 200!
  const retryAppend = await app.inject({
    method: 'POST',
    url: `/api/groups/learning/artifacts/${art2.id}/save`,
    payload: {
      opId: clientOp('client-op-append-1'),
      as: 'append',
      noteId: savedNote.id,
      revision: savedNote.revision,
    },
  })
  assert.equal(retryAppend.statusCode, 200)
  assert.equal((retryAppend.json() as AgentAction).id, appendAction.id)

  const afterAppend = getAnnotation(db, bundle, savedNote.id).item
  assert.equal(afterAppend.revision, savedNote.revision + 1)
  assert.ok(afterAppend.body.includes('录音把隐性节奏问题变成了显性事实'))
  assert.deepEqual(afterAppend.artifactIds, [art.id, art2.id])

  // Undo append restores previous body AND previous artifactIds!
  const undoAppendRes = await app.inject({
    method: 'POST',
    url: `/api/groups/learning/actions/${appendAction.id}/undo`,
    payload: { opId: clientOp('client-op-undo-append-1') },
  })
  assert.equal(undoAppendRes.statusCode, 200)
  assert.equal((undoAppendRes.json() as AgentAction).status, 'undone')
  const reopened = workbench.refreshActions!('learning', [
    { id: 't-save', title: '', messages: [
      { id: 'm-save', role: 'assistant', text: '' },
      { id: 'm-save-2', role: 'assistant', text: '', actions: [appendAction] },
    ] },
    { id: 'unrelated', title: '', messages: [{ id: 'm-save', role: 'assistant', text: '' }] },
  ])
  assert.deepEqual(reopened[0].messages[0].actions, [noteAction])
  assert.deepEqual(reopened[0].messages[1].actions, [undoAppendRes.json()])
  assert.equal(reopened[1].messages[0].actions, undefined)
  const afterUndoAppend = getAnnotation(db, bundle, savedNote.id).item
  assert.equal(afterUndoAppend.body, savedNote.body)
  assert.deepEqual(afterUndoAppend.artifactIds, [art.id])

  // Retry undo with same opId -> idempotent 200; with different opId -> 409.
  assert.equal(
    (await app.inject({
      method: 'POST',
      url: `/api/groups/learning/actions/${appendAction.id}/undo`,
      payload: { opId: clientOp('client-op-undo-append-1') },
    })).statusCode,
    200,
  )
  assert.equal(
    (await app.inject({
      method: 'POST',
      url: `/api/groups/learning/actions/${appendAction.id}/undo`,
      payload: { opId: clientOp('client-op-undo-append-different') },
    })).statusCode,
    409,
  )

  // Trying to undo original create_note now -> 409 because note revision advanced past creation!
  const staleUndoCreate = await app.inject({
    method: 'POST',
    url: `/api/groups/learning/actions/${noteAction.id}/undo`,
    payload: { opId: clientOp('client-op-undo-create-stale') },
  })
  assert.equal(staleUndoCreate.statusCode, 409)
  // Note still exists untouched.
  assert.equal(getAnnotation(db, bundle, savedNote.id).item.body, savedNote.body)

  // Direct create_note + immediate undo cleanly removes the note without leaving trash.
  const freshCreate = workbench.change('learning', 'req-fresh:0', {
    kind: 'create_note',
    body: '临时草稿笔记',
    tags: ['临时'],
  })
  assert.equal(freshCreate.status, 'applied')
  const freshId = freshCreate.target?.kind === 'note' ? freshCreate.target.id : ''
  const undoFresh = await app.inject({
    method: 'POST',
    url: `/api/groups/learning/actions/${freshCreate.id}/undo`,
    payload: { opId: clientOp('client-undo-fresh-1') },
  })
  assert.equal(undoFresh.statusCode, 200)
  assert.equal((undoFresh.json() as AgentAction).status, 'undone')
  assert.equal(listAnnotations(db, bundle, { scope: 'normal' }).items.find(i => i.id === freshId), undefined)
  assert.equal(listAnnotations(db, bundle, { scope: 'trash' }).items.find(i => i.id === freshId), undefined)
})

test('personal concepts participate in concepts list, lookup, graph, local search, restore preflight, and safe undo', async t => {
  const { db, app, getBundle, workbench, bundles } = setupApp()
  registerSearch(app, getBundle, id => noteSearchRows(db, id), { ftsMode: 'memory' })
  t.after(async () => {
    await app.close()
    db.close()
  })

  const bundle = bundles[0]
  const publishedConceptsBefore = structuredClone(bundle.group.concepts)
  const publishedLinksBefore = relationships(bundle.group.concepts)

  const art = workbench.storeArtifact('learning', 't-c', 'm-c', {
    id: 'art-concept-src',
    title: '外化反馈',
    content: { kind: 'markdown', text: '把头脑中隐性的演奏动作借助录音或旁观者转化为可检查的外部对象。' },
    citations: ['help'],
  })

  // Save artifact as personal concept card.
  const saveConceptRes = await app.inject({
    method: 'POST',
    url: `/api/groups/learning/artifacts/${art.id}/save`,
    payload: { opId: clientOp('req-concept:0'), as: 'concept', title: '外化反馈' },
  })
  assert.equal(saveConceptRes.statusCode, 200)
  const conceptAction = saveConceptRes.json() as AgentAction
  assert.equal(conceptAction.status, 'applied')
  assert.equal(conceptAction.canUndo, true)
  assert.equal(conceptAction.target?.kind, 'concept')
  const conceptId = conceptAction.target!.kind === 'concept' ? conceptAction.target.conceptId : ''

  // 1. Appears in GET /api/groups/:groupId concepts list on top of published layer.
  const groupRes = await app.inject({ method: 'GET', url: '/api/groups/learning' })
  const groupData = groupRes.json() as ReadingBundle['group']
  const personalCard = groupData.concepts.find(c => c.id === conceptId)
  assert.ok(personalCard)
  assert.equal(personalCard.personal, true)
  assert.equal(personalCard.artifactId, art.id)
  assert.equal(personalCard.bookId, 'xun')
  assert.deepEqual(personalCard.citations, ['help'])
  assert.equal(groupData.concepts.length, publishedConceptsBefore.length + 1)

  // 2. Appears in Agent reading tool (find_concept).
  const tools = readingTools(bundle)
  const findConcept = tools.tools.find(tool => tool.name === 'find_concept')!
  const lookupOut = await findConcept.execute('call-1', { query: '外化反馈' }, undefined, undefined, undefined!)
  const lookupText = lookupOut.content[0].type === 'text' ? lookupOut.content[0].text : ''
  assert.ok(lookupText.includes(conceptId))
  assert.ok(lookupText.includes('外化反馈'))

  // 3. Participates in concept graph without altering published relationships.
  assert.deepEqual(relationships(bundle.group.concepts), publishedLinksBefore)

  // 4. Participates in local search (scope='concept').
  const searchRes = await app.inject({
    method: 'POST',
    url: '/api/groups/learning/search',
    payload: { query: '外化反馈', scope: 'concept' },
  })
  assert.equal(searchRes.statusCode, 200)
  const searchBody = searchRes.json() as SearchResponse
  assert.ok(searchBody.items.some(hit => hit.category === 'concept' && hit.target.kind === 'concept' && hit.target.conceptId === conceptId))

  // 5. Anchoring a note to the personal concept works AND survives restore preflight via installPersonalConcepts.
  const conceptNote = createAnnotation(db, bundle, {
    kind: 'note',
    body: '练习钢琴时的录音就是外化反馈。',
    target: { kind: 'concept', conceptId },
  }).item
  assert.equal(conceptNote.anchor?.status, 'verified')

  const restoredBundle = sampleBundle()
  installPersonalConcepts(db, restoredBundle)
  installPersonalConcepts(db, restoredBundle) // idempotent
  assert.equal(restoredBundle.group.concepts.filter(c => c.id === conceptId).length, 1)
  assert.equal(getAnnotation(db, restoredBundle, conceptNote.id).item.anchor?.status, 'verified')

  // 6. Undoing the personal concept removes it from list/lookup/search WITHOUT breaking published links, note, or artifact!
  const undoRes = await app.inject({
    method: 'POST',
    url: `/api/groups/learning/actions/${conceptAction.id}/undo`,
    payload: { opId: clientOp('undo-concept-1') },
  })
  assert.equal(undoRes.statusCode, 200)
  assert.equal((undoRes.json() as AgentAction).status, 'undone')

  assert.deepEqual(bundle.group.concepts, publishedConceptsBefore)
  assert.deepEqual(relationships(bundle.group.concepts), publishedLinksBefore)
  // Note still exists intact with stale anchor preserving excerpt & body.
  const survivingNote = getAnnotation(db, bundle, conceptNote.id).item
  assert.equal(survivingNote.body, '练习钢琴时的录音就是外化反馈。')
  assert.equal(survivingNote.anchor?.status, 'stale')
  assert.equal(survivingNote.anchor?.excerpt, '外化反馈')
  // Artifact still exists.
  assert.ok(workbench.artifact('learning', art.id))
  // Local search no longer returns the removed personal concept.
  const afterSearch = (await app.inject({
    method: 'POST',
    url: '/api/groups/learning/search',
    payload: { query: '外化反馈', scope: 'concept' },
  })).json() as SearchResponse
  assert.equal(afterSearch.items.length, 0)
})

test('pending confirmation actions (organize_notes, manage_preferences), requestId recovery, conflicts, and undo', async t => {
  const { db, app, workbench, bundles } = setupApp()
  t.after(async () => {
    await app.close()
    db.close()
  })

  const bundle = bundles[0]
  const legacyPrefs = agentPreferences(db)
  legacyPrefs.save({ style: 'concise', lookup: true, memory: 'auto', instructions: '原始全局偏好' })

  const n1 = createAnnotation(db, bundle, { kind: 'note', body: '笔记一原文', tags: ['旧标签'] }).item
  const n2 = createAnnotation(db, bundle, { kind: 'note', body: '笔记二原文', tags: ['旧标签'] }).item
  const n3 = createAnnotation(db, bundle, { kind: 'note', body: '笔记三原文' }).item

  const reqId = 'agent-req-42'

  // Batch organize_notes (tags + body) generates pending receipt, does NOT mutate yet.
  const pendingTags = workbench.change('learning', `${reqId}:0`, {
    kind: 'organize_notes',
    notes: [
      { id: n1.id, revision: n1.revision },
      { id: n2.id, revision: n2.revision },
    ],
    tags: ['重点', '复盘'],
  })
  assert.equal(pendingTags.status, 'pending')
  assert.equal(pendingTags.canUndo, false)
  assert.ok(pendingTags.description?.includes('2 条'))
  assert.deepEqual(getAnnotation(db, bundle, n1.id).item.tags, ['旧标签'])

  // Pending trash on n3
  const pendingTrash = workbench.change('learning', `${reqId}:1`, {
    kind: 'organize_notes',
    notes: [{ id: n3.id, revision: n3.revision }],
    trash: true,
  })
  assert.equal(pendingTrash.status, 'pending')

  // Pending delete on legacy preference
  const legacyEntry = workbench.preferences('learning').find(e => e.text === '原始全局偏好')!
  const pendingPrefDel = workbench.change('learning', `${reqId}:2`, {
    kind: 'manage_preferences',
    id: legacyEntry.id,
    revision: legacyEntry.revision,
    remove: true,
  })
  assert.equal(pendingPrefDel.status, 'pending')

  // GET /actions?requestId=... recovers all 3 actions in order.
  const actionsRes = await app.inject({ method: 'GET', url: `/api/groups/learning/actions?requestId=${reqId}` })
  assert.equal(actionsRes.statusCode, 200)
  const actionsList = actionsRes.json() as AgentAction[]
  assert.deepEqual(
    actionsList.map(a => a.id),
    [pendingTags.id, pendingTrash.id, pendingPrefDel.id],
  )
  // Cross-group requestId lookup returns empty.
  const otherGroupActions = (await app.inject({ method: 'GET', url: `/api/groups/group-b/actions?requestId=${reqId}` })).json() as AgentAction[]
  assert.deepEqual(otherGroupActions, [])

  // Cross-group confirm rejected -> 404.
  assert.equal(
    (await app.inject({
      method: 'POST',
      url: `/api/groups/group-b/actions/${pendingTags.id}/confirm`,
      payload: { opId: clientOp('confirm-cross-1') },
    })).statusCode,
    404,
  )

  // Confirm batch tags -> updates both notes; idempotent retry succeeds.
  const confirmTags = await app.inject({
    method: 'POST',
    url: `/api/groups/learning/actions/${pendingTags.id}/confirm`,
    payload: { opId: clientOp('confirm-tags-1') },
  })
  assert.equal(confirmTags.statusCode, 200)
  assert.equal((confirmTags.json() as AgentAction).status, 'applied')
  assert.equal((confirmTags.json() as AgentAction).canUndo, true)
  assert.deepEqual(getAnnotation(db, bundle, n1.id).item.tags, ['复盘', '重点'])
  assert.deepEqual(getAnnotation(db, bundle, n2.id).item.tags, ['复盘', '重点'])

  // Retry confirm with same opId -> 200; different opId -> 409.
  assert.equal(
    (await app.inject({
      method: 'POST',
      url: `/api/groups/learning/actions/${pendingTags.id}/confirm`,
      payload: { opId: clientOp('confirm-tags-1') },
    })).statusCode,
    200,
  )
  assert.equal(
    (await app.inject({
      method: 'POST',
      url: `/api/groups/learning/actions/${pendingTags.id}/confirm`,
      payload: { opId: clientOp('confirm-tags-2') },
    })).statusCode,
    409,
  )

  // Undo batch tags restores original tags on both notes!
  const undoTags = await app.inject({
    method: 'POST',
    url: `/api/groups/learning/actions/${pendingTags.id}/undo`,
    payload: { opId: clientOp('undo-tags-1') },
  })
  assert.equal(undoTags.statusCode, 200)
  assert.equal((undoTags.json() as AgentAction).status, 'undone')
  assert.deepEqual(getAnnotation(db, bundle, n1.id).item.tags, ['旧标签'])
  assert.deepEqual(getAnnotation(db, bundle, n2.id).item.tags, ['旧标签'])

  // Confirm trash -> n3 moves to trash; Undo trash -> restores n3 from trash!
  const confirmTrash = await app.inject({
    method: 'POST',
    url: `/api/groups/learning/actions/${pendingTrash.id}/confirm`,
    payload: { opId: clientOp('confirm-trash-1') },
  })
  assert.equal(confirmTrash.statusCode, 200)
  const confirmedTrashAction = confirmTrash.json() as AgentAction
  assert.equal(confirmedTrashAction.status, 'applied')
  assert.equal(confirmedTrashAction.canUndo, true)
  assert.equal(confirmedTrashAction.target, undefined)
  assert.notEqual(getAnnotation(db, bundle, n3.id).item.deletedAt, null)

  const undoTrash = await app.inject({
    method: 'POST',
    url: `/api/groups/learning/actions/${pendingTrash.id}/undo`,
    payload: { opId: clientOp('undo-trash-1') },
  })
  assert.equal(undoTrash.statusCode, 200)
  assert.equal(getAnnotation(db, bundle, n3.id).item.deletedAt, null)

  // Confirm delete on legacy preference -> clears agent_preferences; Undo -> restores both!
  const confirmPrefDel = await app.inject({
    method: 'POST',
    url: `/api/groups/learning/actions/${pendingPrefDel.id}/confirm`,
    payload: { opId: clientOp('confirm-pref-del-1') },
  })
  assert.equal(confirmPrefDel.statusCode, 200)
  assert.equal(legacyPrefs.info().instructions, '')
  assert.equal(workbench.preferences('learning').length, 0)

  const undoPrefDel = await app.inject({
    method: 'POST',
    url: `/api/groups/learning/actions/${pendingPrefDel.id}/undo`,
    payload: { opId: clientOp('undo-pref-del-1') },
  })
  assert.equal(undoPrefDel.statusCode, 200)
  assert.equal(legacyPrefs.info().instructions, '原始全局偏好')
  assert.equal(workbench.preferences('learning')[0]?.text, '原始全局偏好')
})

test('concurrent changes, nested transaction rollback, and group removal rollback leave zero partial state', async t => {
  const { db, app, workbench, bundles } = setupApp()
  t.after(async () => {
    await app.close()
    db.close()
  })

  const bundle = bundles[0]
  const n1 = createAnnotation(db, bundle, { kind: 'note', body: '初始一', tags: ['A'] }).item
  const n2 = createAnnotation(db, bundle, { kind: 'note', body: '初始二', tags: ['A'] }).item

  // 1. Concurrent modification of n2 before batch confirm -> 409 and n1 MUST NOT change!
  const pending = workbench.change('learning', 'req-conc:0', {
    kind: 'organize_notes',
    notes: [
      { id: n1.id, revision: n1.revision },
      { id: n2.id, revision: n2.revision },
    ],
    body: '统一覆盖内容',
  })
  updateAnnotation(db, bundle, n2.id, { revision: n2.revision, body: '用户手动编辑了二' })

  const conflictConfirm = await app.inject({
    method: 'POST',
    url: `/api/groups/learning/actions/${pending.id}/confirm`,
    payload: { opId: clientOp('confirm-conc-1') },
  })
  assert.equal(conflictConfirm.statusCode, 409)
  assert.equal(getAnnotation(db, bundle, n1.id).item.body, '初始一')
  assert.equal(getAnnotation(db, bundle, n2.id).item.body, '用户手动编辑了二')

  // 2. Mid-transaction DB failure rolls back annotation AND workbench tables atomically via nested SAVEPOINT!
  db.exec(`
    CREATE TEMP TRIGGER fail_action_insert
    BEFORE INSERT ON workbench_action
    WHEN NEW.op_id = 'req-boom:0'
    BEGIN
      SELECT RAISE(ABORT, 'simulated disk fault');
    END;
  `)
  const countBefore = listAnnotations(db, bundle).items.length
  assert.throws(() => {
    workbench.change('learning', 'req-boom:0', { kind: 'create_note', body: '不应残留的笔记' })
  })
  assert.equal(listAnnotations(db, bundle).items.length, countBefore)
  assert.equal(workbench.actions('learning', 'req-boom').length, 0)
  db.exec('DROP TRIGGER fail_action_insert')

  // Same opId can succeed once the transient fault is resolved (failed op never consumed opId).
  const recovered = workbench.change('learning', 'req-boom:0', { kind: 'create_note', body: '重试后成功' })
  assert.equal(recovered.status, 'applied')

  // 3. Nested SAVEPOINT inside outer caller transaction rolls back cleanly.
  const countBeforeOuter = listAnnotations(db, bundle).items.length
  db.exec('BEGIN IMMEDIATE')
  workbench.change('learning', 'req-outer:0', { kind: 'create_note', body: '外层回滚测试' })
  db.exec('ROLLBACK')
  assert.equal(listAnnotations(db, bundle).items.length, countBeforeOuter)
  assert.equal(workbench.actions('learning', 'req-outer').length, 0)

  db.exec('BEGIN IMMEDIATE')
  workbench.change('learning', 'req-outer:1', {
    kind: 'save_concept', title: '回滚词卡', definition: '事务内生成',
  })
  db.exec('ROLLBACK')
  assert.equal(bundle.group.concepts.some(concept => concept.title === '回滚词卡'), false)

  // 4. workbench.remove(groupId) runs inside caller SQL transaction without mutating live bundle on rollback.
  workbench.change('learning', 'req-rem:0', { kind: 'save_preference', text: '本组偏好', scope: 'group' })
  workbench.change('learning', 'req-rem:1', { kind: 'save_preference', text: '全局保留偏好', scope: 'global' })
  workbench.change('learning', 'req-rem:2', { kind: 'save_concept', title: '待删词卡', definition: '测试' })
  const conceptsBeforeRemove = bundle.group.concepts.length

  db.exec('BEGIN IMMEDIATE')
  workbench.remove('learning')
  db.exec('ROLLBACK')
  // Rollback preserved both DB rows and live bundle.group.concepts!
  assert.equal(bundle.group.concepts.length, conceptsBeforeRemove)
  assert.ok(workbench.preferences('learning').some(p => p.text === '本组偏好'))

  // Now commit removal: group data deleted, global preference preserved!
  db.exec('BEGIN IMMEDIATE')
  workbench.remove('learning')
  db.exec('COMMIT')
  assert.equal(workbench.preferences('learning').filter(p => p.scope === 'group').length, 0)
  assert.ok(workbench.preferences('learning').some(p => p.scope === 'global' && p.text === '全局保留偏好'))
  assert.equal(workbench.actions('learning', 'req-rem').length, 0)
})

test('private and trashed notes are blocked from workbench changes and never leak in old receipts', async t => {
  const { db, app, workbench, bundles } = setupApp()
  t.after(async () => {
    await app.close()
    db.close()
  })

  const bundle = bundles[0]
  const privateNote = createAnnotation(db, bundle, { kind: 'note', body: '绝对私密内容', private: true }).item
  const trashedNote = createAnnotation(db, bundle, { kind: 'note', body: '回收站内容' }).item
  trashAnnotation(db, bundle, trashedNote.id, { revision: trashedNote.revision })

  // Direct operations on private or trashed notes are blocked with 404.
  for (const forbiddenId of [privateNote.id, trashedNote.id]) {
    assert.throws(
      () => workbench.change('learning', `req-priv:${forbiddenId}`, {
        kind: 'append_note', noteId: forbiddenId, revision: 1, body: '尝试追加',
      }),
      (err: unknown) => err instanceof Error && 'status' in err && (err as { status: number }).status === 404,
    )
    assert.throws(
      () => workbench.change('learning', `req-org:${forbiddenId}`, {
        kind: 'organize_notes', notes: [{ id: forbiddenId, revision: 1 }], tags: ['渗透'],
      }),
      (err: unknown) => err instanceof Error && 'status' in err && (err as { status: number }).status === 404,
    )
  }

  // Ordinary note created & organized via Agent, then user tightens privacy -> old receipts scrub description/target & disable undo!
  const createdAction = workbench.change('learning', 'req-leak:0', {
    kind: 'create_note',
    body: '后来会被设为私密的笔记',
    tags: ['敏感标签'],
  })
  const noteId = createdAction.target?.kind === 'note' ? createdAction.target.id : ''
  const pendingOrg = workbench.change('learning', 'req-leak:1', {
    kind: 'organize_notes',
    notes: [{ id: noteId, revision: 1 }],
    tags: ['公开标签'],
  })
  assert.ok(pendingOrg.description?.includes('公开标签'))

  // User marks the note private.
  updateAnnotation(db, bundle, noteId, { revision: 1, private: true })

  // Old receipts fetched via GET /actions?requestId=... must leak ZERO target/description and disable undo.
  const receipts = (await app.inject({
    method: 'GET',
    url: '/api/groups/learning/actions?requestId=req-leak',
  })).json() as AgentAction[]
  assert.equal(receipts.length, 2)
  const history = workbench.refreshActions!('learning', [{ id: 't-private', title: '', messages: [
    { id: 'm-private', role: 'assistant', text: '', actions: [createdAction, pendingOrg] },
  ] }])
  assert.deepEqual(history[0].messages[0].actions, receipts)
  for (const receipt of receipts) {
    assert.equal(receipt.target, undefined)
    assert.equal(receipt.description, undefined)
    assert.equal(receipt.canUndo, false)
    assert.ok(!JSON.stringify(receipt).includes(noteId))
    assert.ok(!JSON.stringify(receipt).includes('公开标签'))
    assert.ok(!JSON.stringify(receipt).includes('敏感标签'))
  }

  // Confirming or undoing actions touching that now-private note must fail with 409!
  assert.equal(
    (await app.inject({
      method: 'POST',
      url: `/api/groups/learning/actions/${pendingOrg.id}/confirm`,
      payload: { opId: clientOp('confirm-now-priv') },
    })).statusCode,
    409,
  )
  assert.equal(
    (await app.inject({
      method: 'POST',
      url: `/api/groups/learning/actions/${createdAction.id}/undo`,
      payload: { opId: clientOp('undo-now-priv') },
    })).statusCode,
    409,
  )
})

test('real Fastify HTTP server persists workbench data across restart in isolated temp directory', async t => {
  const tempDir = mkdtempSync(join(tmpdir(), 'zhimo-p6-personal-'))
  const dbPath = join(tempDir, 'studio.sqlite3')
  // Boot 1: write preference, artifact, personal concept, and saved note over real HTTP.
  const db1 = new DatabaseSync(dbPath)
  db1.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;')
  const app1 = Fastify()
  let second: { app: ReturnType<typeof Fastify>; db: DatabaseSync } | undefined
  t.after(async () => {
    if (second) {
      await second.app.close()
      second.db.close()
    } else {
      await app1.close()
      db1.close()
    }
    rmSync(tempDir, { recursive: true, force: true })
  })
  const bundle1 = sampleBundle()
  const getBundle1 = registerReader(app1, db1, [bundle1])
  registerAnnotations(app1, db1, getBundle1)
  const wb1 = registerWorkbench(app1, db1, getBundle1)
  wb1.install(bundle1)
  const address1 = await app1.listen({ host: '127.0.0.1', port: 0 })

  const prefRes = await fetch(`${address1}/api/groups/learning/preferences`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '离线重启后仍保留', scope: 'group' }),
  })
  assert.equal(prefRes.status, 201)

  const art = wb1.storeArtifact('learning', 't-http', 'm-http', {
    id: 'art-persist-1',
    title: '重启验证卡片',
    content: { kind: 'markdown', text: '离线可查的结构化内容。' },
    citations: ['steps'],
  })
  const saveConceptRes = await fetch(`${address1}/api/groups/learning/artifacts/${art.id}/save`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ opId: clientOp('req-http:0'), as: 'concept', title: '重启词卡' }),
  })
  const savedAction = (await saveConceptRes.json()) as AgentAction
  assert.equal(saveConceptRes.status, 200, JSON.stringify(savedAction))
  const saveNoteRes = await fetch(`${address1}/api/groups/learning/artifacts/${art.id}/save`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ opId: randomUUID(), as: 'note' }),
  })
  assert.equal(saveNoteRes.status, 200)
  const noteAction = (await saveNoteRes.json()) as AgentAction
  const requestAction = wb1.change('learning', 'req-http:0', {
    kind: 'create_note', body: '模型写入的回执可在重启后找回。',
  })

  await app1.close()
  db1.close()

  // Boot 2: fresh DB connection & fresh bundle -> data and personal concepts reload cleanly!
  const db2 = new DatabaseSync(dbPath)
  db2.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;')
  const app2 = Fastify()
  second = { app: app2, db: db2 }
  const bundle2 = sampleBundle()
  const getBundle2 = registerReader(app2, db2, [bundle2])
  registerAnnotations(app2, db2, getBundle2)
  const wb2 = registerWorkbench(app2, db2, getBundle2)
  wb2.install(bundle2)
  const address2 = await app2.listen({ host: '127.0.0.1', port: 0 })

  const prefs2 = (await (await fetch(`${address2}/api/groups/learning/preferences`)).json()) as PreferenceEntry[]
  assert.equal(prefs2.length, 1)
  assert.equal(prefs2[0].text, '离线重启后仍保留')

  const art2 = (await (await fetch(`${address2}/api/groups/learning/artifacts/${art.id}`)).json()) as Artifact
  assert.equal(art2.title, '重启验证卡片')

  const group2 = (await (await fetch(`${address2}/api/groups/learning`)).json()) as ReadingBundle['group']
  assert.ok(group2.concepts.some(c => c.personal && c.title === '重启词卡' && c.artifactId === art.id))

  const actions2 = (await (await fetch(`${address2}/api/groups/learning/actions?requestId=req-http`)).json()) as AgentAction[]
  assert.equal(actions2.length, 1)
  assert.equal(actions2[0].id, requestAction.id)
  assert.equal(noteAction.target?.kind, 'note')
  const savedNote = getAnnotation(db2, bundle2, noteAction.target.id).item
  assert.deepEqual(savedNote.artifactIds, [art.id])
  assert.match(savedNote.body, /离线可查的结构化内容。/)

  // Undo across restart works cleanly!
  const undoAfterRestart = await fetch(`${address2}/api/groups/learning/actions/${savedAction.id}/undo`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ opId: clientOp('undo-after-restart-1') }),
  })
  assert.equal(undoAfterRestart.status, 200)
  const groupAfterUndo = (await (await fetch(`${address2}/api/groups/learning`)).json()) as ReadingBundle['group']
  assert.equal(groupAfterUndo.concepts.some(c => c.title === '重启词卡'), false)
})
