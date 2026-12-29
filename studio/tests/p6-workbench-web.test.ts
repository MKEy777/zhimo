import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium, expect } from '@playwright/test'
import react from '@vitejs/plugin-react'
import Fastify from 'fastify'
import { createServer, type Plugin } from 'vite'
import { registerReportGraph } from '../server/report-graph.js'
import { sampleBundle } from '../server/sample.js'
import type { AnnotationRecord } from '../shared/annotations.js'
import type { ReadingTarget } from '../shared/location.js'
import {
  defaultAgentPreferences,
  type AgentEvent,
  type AgentRequest,
  type Message,
  type ModelProfile,
  type Passage,
  type ReaderGroup,
  type Thread,
} from '../shared/types.js'
import type {
  AgentAction,
  AppDestination,
  Artifact,
  GroupMap,
  PassageRange,
  PreferenceEntry,
  RewritePreview,
  SaveArtifact,
} from '../shared/workbench.js'

const studio = fileURLToPath(new URL('../', import.meta.url))
const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/Q0AAAAASUVORK5CYII=',
  'base64',
)

interface WorkbenchHarnessBridge {
  setKind(kind: 'side' | 'work'): void
  openReportGraph(open: boolean): void
  showSavedArtifact(id: string): void
  attachRange(first: Passage, range: PassageRange): void
  attachNote(id: string, label?: string): void
  getState(): {
    visited: ReadingTarget[]
    sources: string[]
    destinations: AppDestination[]
    appliedPreviews: string[]
    changedCount: number
    reportGraphClosed: number
  }
}

declare global {
  interface Window {
    __p6Test?: WorkbenchHarnessBridge
  }
}

const harnessHtml = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>P6 Workbench Test Harness</title>
</head>
<body>
  <div id="root"></div>
  <script type="module" src="/@p6-wb-harness.js"></script>
</body>
</html>`

const harnessModule = `
import React, { useCallback, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import '/web/styles.css'
import { AgentPanel, useAgent } from '/web/agent.tsx'
import { ReportGraphView } from '/web/workbench/report-graph.tsx'
import { SavedArtifact } from '/web/workbench/saved-artifact.tsx'
import { api, groupApi } from '/web/api.ts'

const h = React.createElement

function Harness() {
  const [group, setGroup] = useState(null)
  const [prefs, setPrefs] = useState(null)
  const [catalog, setCatalog] = useState(null)
  const [kind, setKind] = useState('side')
  const [reportGraphOpen, setReportGraphOpen] = useState(false)
  const [savedArtifactId, setSavedArtifactId] = useState('')
  const [visited, setVisited] = useState([])
  const [sources, setSources] = useState([])
  const [destinations, setDestinations] = useState([])
  const [appliedPreviews, setAppliedPreviews] = useState([])
  const [changedCount, setChangedCount] = useState(0)
  const [reportGraphClosed, setReportGraphClosed] = useState(0)

  useEffect(() => {
    void Promise.all([
      api(groupApi('learning')),
      api('/api/agent/preferences'),
      api('/api/models'),
    ]).then(([g, p, c]) => {
      setGroup(g)
      setPrefs(p)
      setCatalog(c)
    })
  }, [])

  const state = useAgent('learning', prefs || undefined, catalog || undefined, true, Boolean(group?.workbench))

  const onVisit = useCallback(target => setVisited(prev => [...prev, target]), [])
  const onSource = useCallback(id => setSources(prev => [...prev, id]), [])
  const onDestination = useCallback(dest => setDestinations(prev => [...prev, dest]), [])
  const onChanged = useCallback(() => setChangedCount(n => n + 1), [])
  const onApply = useCallback(async preview => {
    setAppliedPreviews(prev => [...prev, preview.id])
  }, [])
  const onCloseReport = useCallback(() => {
    setReportGraphClosed(n => n + 1)
    setReportGraphOpen(false)
  }, [])

  useEffect(() => {
    window.__p6Test = {
      setKind,
      openReportGraph: setReportGraphOpen,
      showSavedArtifact: setSavedArtifactId,
      attachRange: (first, range) => state.attach(first, range),
      attachNote: (id, label) => state.attachNote(id, label),
      getState: () => ({
        visited,
        sources,
        destinations,
        appliedPreviews,
        changedCount,
        reportGraphClosed,
      }),
    }
  }, [state, visited, sources, destinations, appliedPreviews, changedCount, reportGraphClosed])

  if (!group || !prefs || !catalog) return h('p', null, 'loading')

  return h(
    'div',
    { style: { position: 'relative', height: '100dvh', width: '100vw', overflow: 'hidden', display: 'flex' } },
    h(
      'div',
      { style: { flex: 1, minWidth: 0, height: '100%', display: 'flex', flexDirection: 'column' } },
      savedArtifactId
        ? h('section', { 'aria-label': '已保存展示预览', style: { padding: 10, borderBottom: '1px solid var(--line)', maxHeight: '42vh', overflow: 'auto' } },
            h(SavedArtifact, { groupId: group.id, id: savedArtifactId, onVisit, onSource }))
        : null,
      h(
        'div',
        { style: { flex: 1, minHeight: 0, position: 'relative' } },
        h(AgentPanel, {
          kind,
          group,
          model: catalog.profiles[0],
          modelError: '',
          state,
          chapterId: group.chapters[0].id,
          onClose: () => setKind('side'),
          onExpand: () => setKind('work'),
          onSettings: () => {},
          onSource,
          onReplace: async () => {},
          onRead: p => onVisit({ kind: 'reader', ...p }),
          onVisit,
          onDestination,
          onChanged,
          onApply,
        }),
      ),
    ),
    reportGraphOpen
      ? h(ReportGraphView, { groupId: group.id, onVisit, onSource, onClose: onCloseReport })
      : null,
  )
}

createRoot(document.getElementById('root')).render(h(Harness))
`

function harnessPlugin(): Plugin {
  return {
    name: 'p6-wb-harness',
    resolveId(id) {
      if (id === '/@p6-wb-harness.js') return '\0p6-wb-harness.js'
      return null
    },
    load(id) {
      if (id === '\0p6-wb-harness.js') return harnessModule
      return null
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url === '/__p6-wb-harness.html') {
          void server.transformIndexHtml(req.url, harnessHtml).then(html => {
            res.setHeader('Content-Type', 'text/html; charset=utf-8')
            res.end(html)
          }, next)
          return
        }
        next()
      })
    },
  }
}

test('P6 工作台全链路：上下文/地图/偏好、富展示与安全渲染、一键保存撤销、改写对比、导航防重、requestId 恢复、主干图与 1330/390px 响应式', { timeout: 120_000 }, async () => {
  const temp = await mkdtemp(join(tmpdir(), 'zhimo-p6-wb-web-'))
  const bundle = sampleBundle()
  const group: ReaderGroup = {
    ...bundle.group,
    workbench: true,
    format: 'report',
    light: true,
    incomplete: true,
    gaps: ['《师说》关于“传道”的语境尚待补充核对。'],
  }
  bundle.group = group

  const app = Fastify()
  const seenLibraryHeaders: string[] = []
  const illustrationRequests: string[] = []
  const agentRequests: AgentRequest[] = []
  const saveCalls: { artifactId: string; body: SaveArtifact }[] = []
  const createArtifactCalls: { messageId: string; threadId: string }[] = []
  const confirmCalls: { id: string; opId: string }[] = []
  const undoCalls: { id: string; opId: string }[] = []
  const recoveryQueries: string[] = []
  const rewriteCalls: { previewId: string; opId: string }[] = []

  const model: ModelProfile = {
    id: 'p6-mock', name: '本地精读模型', model: 'mock-p6', baseUrl: 'http://127.0.0.1:1/v1',
    hasKey: false, contextWindow: 200_000, maxTokens: 4096, levels: { medium: 'medium' },
    defaultThinking: 'medium', supportsImages: true,
  }

  let preferences: PreferenceEntry[] = [
    { id: 'pref-1', scope: 'group', text: '回答尽量附原著出处。', enabled: true, revision: 1 },
    { id: 'pref-2', scope: 'global', text: '避免空泛总结。', enabled: true, revision: 1 },
  ]
  let prefSeq = 3

  const groupMap: GroupMap = {
    title: group.title,
    summary: '比较荀子《劝学》与韩愈《师说》对借力学习与请教他人的论述。',
    books: [
      { id: 'xun', title: '劝学', author: '荀子', role: '强调借助外物与日积月累', sourceIds: ['learning-xunzi'] },
      { id: 'han', title: '师说', author: '韩愈', role: '阐明解惑与术业有专攻', sourceIds: ['learning-han'] },
    ],
    chapters: group.chapters.map(ch => ({ id: ch.id, title: ch.title, questions: [`${ch.title}的核心依据是什么？`] })),
    concepts: group.concepts.map(c => ({ id: c.id, title: c.title, bookId: c.bookId })),
    gaps: ['《师说》关于“传道”的语境尚待补充核对。'],
  }

  const normalNotes: AnnotationRecord[] = [
    {
      id: 'note-public-1', groupId: 'learning', kind: 'note', body: '普通笔记：善假于物重在工具方法。',
      color: '#5d97c4', private: false, revision: 2, createdAt: 1, updatedAt: 2, deletedAt: null,
      tags: ['精读'], anchor: null,
    },
    {
      id: 'note-private-secret', groupId: 'learning', kind: 'note', body: 'SECRET_PRIVATE_SHOULD_NOT_APPEAR',
      color: '#5d97c4', private: true, revision: 1, createdAt: 1, updatedAt: 2, deletedAt: null,
      tags: [], anchor: null,
    },
  ]

  const artifacts = new Map<string, Artifact>()
  const actionsById = new Map<string, AgentAction>()
  const savesByOpId = new Map<string, AgentAction>()
  const actionsByRequestId = new Map<string, AgentAction[]>()
  const threads: Thread[] = []
  let actionSeq = 1

  const part1: Passage = {
    chapterId: 'borrow', blockId: 'opening', from: 0, to: 13,
    text: bundle.group.chapters[0].blocks[0].text.slice(0, 13),
  }
  const part2: Passage = {
    chapterId: 'borrow', blockId: 'decision', from: 0, to: 11,
    text: bundle.group.chapters[0].blocks[1].text.slice(0, 11),
  }

  const richArtifacts: Artifact[] = [
    {
      id: 'art-table', title: '两位作者立场对照表', citations: ['boat', 'ask'],
      range: { parts: [part1, part2] },
      content: {
        kind: 'table',
        columns: ['作者', '核心概念', '原著立场'],
        rows: [
          ['荀子', '善假于物', '借助舟楫舆马弥补自身限制'],
          ['韩愈', '术业有专攻', '闻道有先后，可向专长者请教'],
        ],
      },
    },
    {
      id: 'art-math', title: '练习效率公式', citations: [],
      content: { kind: 'math', text: 'E = \\frac{s}{v} + \\sum_{i=1}^{n} \\Delta_i' },
    },
    {
      id: 'art-mermaid', title: '精读推理流程', citations: [],
      content: { kind: 'mermaid', text: 'flowchart TD\n  A[发现卡点] --> B[查阅原著]\n  B --> C[对照实践]' },
    },
    {
      id: 'art-graph', title: '概念支撑关系图', citations: ['help'],
      content: {
        kind: 'graph',
        graph: {
          nodes: [
            { id: 'n1', label: '善假于物', target: { kind: 'concept', conceptId: 'use' } },
            { id: 'n2', label: '劝学原句', citationId: 'help', target: { kind: 'source', sourceId: 'learning-xunzi', block: 2, from: 26, to: 38, text: '君子生非异也，善假于物也。' } },
          ],
          edges: [{ from: 'n1', to: 'n2', label: '出处支撑' }],
        },
      },
    },
    {
      id: 'art-image-page', title: '原书扫描页插图', citations: ['boat'],
      content: { kind: 'image', image: { sourceId: 'learning-xunzi', page: 2 } },
    },
    {
      id: 'art-image-epub', title: 'EPUB 节内插图', citations: [],
      content: { kind: 'image', image: { sourceId: 'learning-han', block: 1, image: 0 } },
    },
  ]
  for (const art of richArtifacts) artifacts.set(art.id, art)

  const editablePreview: RewritePreview = {
    id: 'prev-editable',
    range: { parts: [part1, part2] },
    paragraphs: [
      { text: '你独自练琴时卡在同一小节，可以先录下过程再请同行朋友听辨。', citations: ['boat'] },
    ],
    evidence: [group.citations.boat],
    notes: 2,
    highlights: 1,
    terms: 3,
  }

  const blockedPreview: RewritePreview = {
    id: 'prev-blocked',
    range: { parts: [part1, part2] },
    paragraphs: [{ text: '跨章或特殊排版改写稿仅供预览。', citations: [] }],
    notes: 1,
    highlights: 0,
    terms: 1,
    blocked: '跨章或含特殊排版选区不支持直接写回，可保存为笔记。',
  }

  app.addHook('onRequest', async (req, reply) => {
    if (req.headers['x-zhimo'] !== 'studio') return reply.code(403).send({ error: 'Missing X-Zhimo' })
    const lib = req.headers['x-zhimo-library']
    if (typeof lib === 'string') seenLibraryHeaders.push(lib)
    reply.header('X-Zhimo-Library', 'lib-p6-test')
  })

  app.get('/api/health', async () => ({ app: 'zhimo-studio', offlineReading: true }))
  app.get('/api/agent/preferences', async () => defaultAgentPreferences)
  app.get('/api/models', async () => ({ defaultId: model.id, profiles: [model] }))
  app.get('/api/model', async () => model)
  app.get('/api/ocr', async () => ({ mode: 'off', sharedModel: '', custom: model }))
  app.get('/api/groups', async () => [group])
  app.get('/api/groups/learning', async () => group)
  app.get('/api/groups/learning/threads', async () => threads)
  app.get('/api/groups/learning/map', async () => groupMap)
  app.put('/api/groups/learning/progress', async ({ body }) => body)
  app.get('/api/groups/learning/annotations/marks', async () => ({ marks: [], contentRevision: 1 }))
  app.get<{ Params: { id: string } }>('/api/groups/learning/sources/:id', async ({ params }, reply) => {
    const source = bundle.sources.find(item => item.id === params.id)
    if (!source) return reply.code(404).send({ error: '找不到原著' })
    return { ...source, start: 0, total: source.blocks.length }
  })
  app.post<{ Params: { previewId: string }; Body: { opId: string } }>(
    '/api/groups/learning/rewrites/:previewId/apply', async ({ params, body }) => {
      rewriteCalls.push({ ...params, ...body })
      return { revisionId: 'revision-fixture', group }
    },
  )

  registerReportGraph(app, id => (id === 'learning' ? bundle : undefined))

  app.get<{ Querystring: { scope?: string } }>('/api/groups/learning/annotations', async ({ query }) => {
    const items = query.scope === 'normal' ? normalNotes.filter(n => !n.private && !n.deletedAt) : normalNotes
    return { items, marks: [], tags: ['精读'], contentRevision: 1, total: items.length }
  })

  app.get('/api/groups/learning/preferences', async () => preferences)
  app.post<{ Body: { text: string; scope: 'group' | 'global' } }>('/api/groups/learning/preferences', async ({ body }) => {
    const entry: PreferenceEntry = { id: `pref-${prefSeq++}`, scope: body.scope, text: body.text, enabled: true, revision: 1 }
    preferences = [entry, ...preferences]
    return entry
  })
  app.patch<{ Params: { entryId: string }; Body: { revision: number; enabled?: boolean; text?: string } }>(
    '/api/groups/learning/preferences/:entryId',
    async ({ params, body }, reply) => {
      const idx = preferences.findIndex(item => item.id === params.entryId)
      if (idx < 0) return reply.code(404).send({ error: '未找到偏好条目' })
      const current = preferences[idx]
      if (current.revision !== body.revision) return reply.code(409).send({ error: '偏好版本冲突' })
      const updated: PreferenceEntry = {
        ...current,
        enabled: body.enabled ?? current.enabled,
        text: body.text ?? current.text,
        revision: current.revision + 1,
      }
      preferences[idx] = updated
      return updated
    },
  )
  app.delete<{ Params: { entryId: string }; Querystring: { revision?: string } }>(
    '/api/groups/learning/preferences/:entryId',
    async ({ params, query }, reply) => {
      const idx = preferences.findIndex(item => item.id === params.entryId)
      if (idx < 0) return reply.code(404).send({ error: '未找到偏好条目' })
      if (Number(query.revision) !== preferences[idx].revision) return reply.code(409).send({ error: '版本冲突' })
      preferences.splice(idx, 1)
      return { ok: true as const }
    },
  )

  app.get<{ Params: { artifactId: string } }>('/api/groups/learning/artifacts/:artifactId', async ({ params }, reply) => {
    const item = artifacts.get(params.artifactId)
    return item ?? reply.code(404).send({ error: '未找到展示对象' })
  })

  app.post<{ Body: { messageId: string; threadId: string } }>('/api/groups/learning/artifacts', async ({ body }) => {
    createArtifactCalls.push(body)
    const created: Artifact = {
      id: `art-msg-${body.messageId}`,
      title: 'Markdown 回答摘要',
      content: { kind: 'markdown', text: '保存自普通 Markdown 回答。' },
      citations: ['boat'],
    }
    artifacts.set(created.id, created)
    return created
  })

  app.post<{ Params: { artifactId: string }; Body: SaveArtifact }>(
    '/api/groups/learning/artifacts/:artifactId/save',
    async ({ params, body }) => {
      assert.ok(body.opId && body.opId.length > 8, 'SaveArtifact 必须包含客户端 UUID opId')
      saveCalls.push({ artifactId: params.artifactId, body })
      const previous = savesByOpId.get(body.opId)
      if (previous) return previous
      const action: AgentAction = {
        id: `act-save-${actionSeq++}`,
        label: body.as === 'note' ? '已保存为新笔记' : body.as === 'append' ? '已追加到普通笔记' : `已保存词卡「${body.title}」`,
        status: 'applied',
        canUndo: true,
        target: body.as === 'concept' ? { kind: 'concept', conceptId: 'use' } : { kind: 'note', id: 'note-public-1' },
      }
      actionsById.set(action.id, action)
      savesByOpId.set(body.opId, action)
      return action
    },
  )

  app.post<{ Params: { actionId: string }; Body: { opId: string } }>(
    '/api/groups/learning/actions/:actionId/confirm',
    async ({ params, body }, reply) => {
      assert.ok(body.opId)
      confirmCalls.push({ id: params.actionId, opId: body.opId })
      const existing = actionsById.get(params.actionId)
      if (!existing) return reply.code(404).send({ error: '未找到操作' })
      const updated: AgentAction = { ...existing, status: 'applied', canUndo: true }
      actionsById.set(updated.id, updated)
      return updated
    },
  )

  app.post<{ Params: { actionId: string }; Body: { opId: string } }>(
    '/api/groups/learning/actions/:actionId/undo',
    async ({ params, body }, reply) => {
      assert.ok(body.opId)
      undoCalls.push({ id: params.actionId, opId: body.opId })
      const existing = actionsById.get(params.actionId)
      if (!existing) return reply.code(404).send({ error: '未找到操作' })
      const updated: AgentAction = { ...existing, status: 'undone', canUndo: false }
      actionsById.set(updated.id, updated)
      return updated
    },
  )

  app.get<{ Querystring: { requestId?: string } }>('/api/groups/learning/actions', async ({ query }) => {
    if (query.requestId) recoveryQueries.push(query.requestId)
    return query.requestId ? (actionsByRequestId.get(query.requestId) ?? []) : []
  })

  app.get<{ Params: { sourceId: string }; Querystring: { page?: string; block?: string; image?: string } }>(
    '/api/groups/learning/sources/:sourceId/illustration',
    async (req, reply) => {
      illustrationRequests.push(`${req.params.sourceId}?${new URLSearchParams(req.query as Record<string, string>).toString()}`)
      reply.type('image/png')
      return ONE_PIXEL_PNG
    },
  )

  app.post<{ Body: AgentRequest }>('/api/groups/learning/agent', async (request, reply) => {
    const body = request.body
    agentRequests.push(body)
    assert.ok(body.requestId, '每次新请求必须带 requestId')
    const threadId = body.threadId || `thread-${threads.length + 1}`
    let thread = threads.find(t => t.id === threadId)
    if (!thread) {
      thread = { id: threadId, title: body.question, messages: [] }
      threads.unshift(thread)
    }
    thread.messages.push({ id: `u-${agentRequests.length}`, role: 'user', text: body.question, passage: body.passage, range: body.range })

    reply.hijack()
    reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Zhimo-Library': 'lib-p6-test' })
    const emit = (event: AgentEvent) => reply.raw.write(`data: ${JSON.stringify(event)}\n\n`)
    emit({ type: 'start', threadId })

    if (body.question === '生产入口精读验收') {
      assert.ok(body.range)
      const msg: Message = {
        id: `a-${agentRequests.length}`,
        role: 'assistant',
        text: '这是阅读页选区的核对结果。',
        evidence: [{ label: '查看原选区', target: { kind: 'reader', ...body.range.parts[0] } }],
        preview: { ...editablePreview, range: body.range },
        destination: 'graph',
      }
      thread.messages.push(msg)
      emit({ type: 'done', message: msg })
      reply.raw.end()
      return
    }

    if (body.question.includes('测试中断恢复')) {
      const committed: AgentAction = {
        id: `act-recover-${actionSeq++}`,
        label: '已记住偏好：对比时附页码',
        status: 'applied',
        canUndo: true,
      }
      actionsById.set(committed.id, committed)
      actionsByRequestId.set(body.requestId, [committed])
      emit({ type: 'delta', text: '正在写入偏好…' })
      // Abruptly end stream WITHOUT 'done' event to trigger client requestId recovery!
      reply.raw.end()
      return
    }

    if (body.question.includes('受阻改写')) {
      emit({ type: 'rewrite_preview', preview: blockedPreview })
      const msg: Message = {
        id: `a-${agentRequests.length}`,
        role: 'assistant',
        text: '以下为跨章改写预览，仅供审阅。',
        preview: blockedPreview,
      }
      thread.messages.push(msg)
      emit({ type: 'done', message: msg, contextUsage: { tokens: 2400, contextWindow: 200_000 } })
      reply.raw.end()
      return
    }

    const pendingAction: AgentAction = {
      id: `act-pending-${actionSeq++}`,
      label: '批量归类 2 条普通笔记',
      description: '将为 2 条普通笔记添加「精读对照」标签。',
      status: 'pending',
      canUndo: true,
      target: { kind: 'note', id: 'note-public-1' },
    }
    actionsById.set(pendingAction.id, pendingAction)

    const markdownText = [
      '下面结合公式 $E = mc^2$ 与表格对照两位作者：',
      '',
      '| 作者 | 要点 |',
      '| --- | --- |',
      '| 荀子 | 善假于物 |',
      '| 韩愈 | 术业有专攻 |',
      '',
      '```mermaid',
      'flowchart LR',
      '  X[自练] --> Y[请教]',
      '  Y --> Z@{ img: "https://evil.invalid/diagram.png" }',
      '  click X "https://evil.invalid/diagram-link"',
      '```',
      '',
      '<script>window.__p6xss = 1</script>',
      '![外链禁止](https://evil.invalid/tracker.png)',
    ].join('\n')

    emit({ type: 'step', text: '查阅书组地图与原著段落' })
    for (const art of richArtifacts) emit({ type: 'artifact', artifact: art })
    emit({ type: 'action', action: pendingAction })
    emit({ type: 'evidence', evidence: { label: '《劝学》借舟楫句', target: { kind: 'reader', ...part1 } } })
    emit({ type: 'rewrite_preview', preview: editablePreview })
    emit({ type: 'delta', text: markdownText })

    const assistantMsg: Message = {
      id: `a-${agentRequests.length}`,
      role: 'assistant',
      text: markdownText,
      citations: ['boat'],
      artifacts: richArtifacts,
      actions: [pendingAction],
      evidence: [{ label: '《劝学》借舟楫句', target: { kind: 'reader', ...part1 } }],
      preview: editablePreview,
      destination: 'notes',
      usage: 120,
    }
    thread.messages.push(assistantMsg)
    emit({ type: 'done', message: assistantMsg, contextUsage: { tokens: 1800, contextWindow: 200_000 } })
    reply.raw.end()
  })

  const backend = await app.listen({ host: '127.0.0.1', port: 0 })
  const frontend = createHttpServer()
  const vite = await createServer({
    root: studio,
    configFile: false,
    plugins: [harnessPlugin(), react()],
    cacheDir: join(temp, 'vite-cache'),
    optimizeDeps: { include: ['@assistant-ui/react', '@xyflow/react', '@dagrejs/dagre', 'streamdown/core', 'diff', 'dompurify', 'katex'] },
    server: { middlewareMode: true, hmr: { server: frontend }, watch: null, proxy: { '/api': { target: backend } } },
  })

  frontend.on('request', vite.middlewares)
  let browser
  try {
    frontend.listen(0, '127.0.0.1')
    await once(frontend, 'listening')
    const address = frontend.address()
    assert.ok(address && typeof address !== 'string')
    const base = `http://127.0.0.1:${address.port}`

    try { browser = await chromium.launch({ channel: 'chrome', headless: true }) }
    catch { browser = await chromium.launch({ headless: true }) }

    const context = await browser.newContext({ viewport: { width: 1330, height: 860 }, acceptDownloads: true })
    const externalRequests: string[] = []
    await context.route('**/*', route => {
      const url = route.request().url()
      if (url.startsWith(base + '/') || url.startsWith('blob:') || url.startsWith('data:')) {
        return route.continue()
      }
      externalRequests.push(url)
      return route.abort()
    })

    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    const pageErrors: string[] = []
    page.on('pageerror', err => pageErrors.push(err.message))

    await page.goto(`${base}/__p6-wb-harness.html`)
    await expect(page.getByLabel('精读 Agent', { exact: true })).toBeVisible()

    // 1. Multi-passage attach(first, { parts }) + attachNote(id)
    await page.evaluate(
      ({ p1, p2 }) => {
        window.__p6Test!.attachRange(p1, { parts: [p1, p2] })
        window.__p6Test!.attachNote('note-public-1', '普通笔记：善假于物')
      },
      { p1: part1, p2: part2 },
    )
    await expect(page.locator('.draft-passage')).toContainText('共 2 段')
    await expect(page.getByLabel('本轮附加材料')).toContainText('笔记：普通笔记：善假于物')

    // 2. Context dialog: includePreferences enabled even when instructions='', note picker excludes private notes, map & preferences CRUD!
    await page.getByRole('button', { name: '本次上下文' }).click()
    const ctxDialog = page.getByRole('dialog', { name: '本次上下文' })
    const prefCheck = ctxDialog.getByRole('checkbox', { name: '使用回答偏好' })
    await expect(prefCheck).toBeEnabled()
    await expect(prefCheck).toBeChecked()
    await expect(ctxDialog.getByRole('checkbox', { name: '附带书组认知地图' })).toBeChecked()
    await expect(ctxDialog.getByRole('checkbox', { name: '允许查阅普通笔记' })).toBeChecked()

    await ctxDialog.getByRole('button', { name: '选择普通笔记' }).click()
    await expect(ctxDialog).toContainText('善假于物重在工具方法')
    await expect(ctxDialog).not.toContainText('SECRET_PRIVATE_SHOULD_NOT_APPEAR')

    // Cognitive Map tab
    await ctxDialog.getByRole('tab', { name: '书组地图' }).click()
    await expect(ctxDialog).toContainText('强调借助外物与日积月累')
    await expect(ctxDialog).toContainText('关于“传道”的语境尚待补充核对')

    // Preferences tab: create (global), edit, disable, delete
    await ctxDialog.getByRole('tab', { name: '偏好列表' }).click()
    await expect(ctxDialog).toContainText('回答尽量附原著出处。')
    await ctxDialog.getByLabel('新增对话偏好').fill('分条列出关键依据。')
    await ctxDialog.getByLabel('偏好适用范围').selectOption('global')
    await ctxDialog.getByRole('button', { name: '添加偏好' }).click()
    await expect(ctxDialog).toContainText('分条列出关键依据。')

    const newItem = ctxDialog.locator('.wb-pref-item').filter({ hasText: '分条列出关键依据。' })
    await newItem.getByRole('button', { name: '编辑' }).click()
    await ctxDialog.getByLabel('编辑偏好内容').fill('分条列出原著关键依据。')
    await ctxDialog.getByRole('button', { name: '保存' }).click()
    await expect(ctxDialog).toContainText('分条列出原著关键依据。')

    const editedItem = ctxDialog.locator('.wb-pref-item').filter({ hasText: '分条列出原著关键依据。' })
    await editedItem.getByRole('button', { name: '禁用' }).click()
    await expect(editedItem).toContainText('已禁用')
    await editedItem.getByRole('button', { name: '删除' }).click()
    await expect(ctxDialog.locator('.wb-pref-item').filter({ hasText: '分条列出原著关键依据。' })).toHaveCount(0)
    await ctxDialog.getByRole('button', { name: '完成' }).click()

    // 3. Send message in workspace mode (1330px), verify SSE streaming of all P6 fields, security, KaTeX, Mermaid, CSV, illustrations, actions, compare, destination!
    await page.evaluate(() => window.__p6Test!.setKind('work'))
    const work = page.getByLabel('Agent 工作台', { exact: true })
    await work.getByRole('textbox', { name: '给 Agent 的消息' }).fill('比较荀子与韩愈并生成改写预览')
    await work.getByRole('button', { name: '发送消息' }).click()

    // Wait for assistant turn + destination callback (EXACTLY ONCE!)
    await expect(work.locator('.turn.assistant')).toContainText('善假于物')
    await expect.poll(async () => (await page.evaluate(() => window.__p6Test!.getState().destinations)).length).toBe(1)
    assert.deepEqual(await page.evaluate(() => window.__p6Test!.getState().destinations), ['notes'])

    // Verify AgentRequest payload had requestId, range, noteIds, extended context!
    assert.equal(agentRequests.length, 1)
    assert.ok(agentRequests[0].requestId)
    assert.equal(agentRequests[0].range?.parts.length, 2)
    assert.deepEqual(agentRequests[0].noteIds, ['note-public-1'])
    assert.equal(agentRequests[0].context?.includeMap, true)
    assert.equal(agentRequests[0].context?.includeNotes, true)
    assert.equal(agentRequests[0].context?.includePosition, true)
    assert.equal(agentRequests[0].context?.includePreferences, true)

    // Verify XSS blocked, external image blocked, local KaTeX & Mermaid rendered!
    assert.equal(await page.evaluate(() => Boolean((window as unknown as { __p6xss?: number }).__p6xss)), false)
    assert.equal(await work.locator('.turn.assistant script').count(), 0)
    assert.equal(await work.locator('.turn.assistant img[src^="https://"]').count(), 0)
    await expect(work.locator('.turn.assistant .katex').first()).toBeVisible()
    await expect(work.locator('.turn.assistant .wb-mermaid-canvas > svg')).toBeVisible()
    assert.equal(await work.locator('.turn.assistant .wb-mermaid foreignObject').count(), 0)
    assert.equal(await work.locator('.turn.assistant .wb-mermaid-canvas image, .turn.assistant .wb-mermaid-canvas a').count(), 0)

    // Verify CSV download on Markdown table in chat!
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      work.locator('.turn.assistant').getByRole('button', { name: '导出 CSV' }).click(),
    ])
    assert.match(download.suggestedFilename(), /\.csv$/)

    // Verify Workbench Canvas (right pane) displays all artifact tabs including table, math, mermaid, graph, page image & epub image!
    const canvas = work.getByLabel('读本材料')
    await expect(canvas).toContainText('两位作者立场对照表')
    await canvas.getByRole('tab', { name: '练习效率公式' }).click()
    await expect(canvas.locator('.wb-math-render .katex')).toBeVisible()
    await canvas.getByRole('tab', { name: '精读推理流程' }).click()
    await expect(canvas.locator('.wb-mermaid-canvas > svg')).toBeVisible()
    await canvas.getByRole('tab', { name: '概念支撑关系图' }).click()
    await expect(canvas.locator('.wb-graph-node')).toHaveCount(2)
    await canvas.locator('.wb-graph-node').filter({ hasText: '劝学原句' }).click()
    await canvas.getByRole('button', { name: '核验原文' }).click()
    await expect.poll(async () => (await page.evaluate(() => window.__p6Test!.getState().sources)).includes('help')).toBe(true)

    // Check PDF page illustration & EPUB block/image illustration fetched via request() with isolation headers!
    await canvas.getByRole('tab', { name: '原书扫描页插图' }).click()
    await expect(canvas.locator('.wb-illustration img')).toBeVisible()
    await canvas.getByRole('tab', { name: 'EPUB 节内插图' }).click()
    await expect(canvas.locator('.wb-illustration img')).toBeVisible()
    assert.ok(illustrationRequests.some(u => u === 'learning-xunzi?page=2'))
    assert.ok(illustrationRequests.some(u => u === 'learning-han?block=1&image=0'))
    assert.ok(seenLibraryHeaders.includes('lib-p6-test'))

    // Verify one-click save on artifact (存为笔记 + 追加到笔记 + 存为词卡 + 撤销) and attach to next turn!
    await canvas.getByRole('tab', { name: '两位作者立场对照表' }).click()
    await canvas.getByRole('button', { name: '附带到下轮' }).click()
    await expect(work.getByLabel('本轮附加材料')).toContainText('展示：两位作者立场对照表')

    await canvas.getByRole('button', { name: '存为笔记' }).click()
    await expect.poll(() => saveCalls.some(c => c.artifactId === 'art-table' && c.body.as === 'note')).toBe(true)

    await canvas.getByRole('button', { name: '追加到笔记' }).click()
    await canvas.getByRole('button', { name: '确认追加' }).click()
    await expect.poll(() => saveCalls.some(c => c.artifactId === 'art-table' && c.body.as === 'append' && c.body.noteId === 'note-public-1')).toBe(true)

    await canvas.getByRole('button', { name: '存为词卡' }).click()
    await canvas.getByRole('button', { name: '确认存为词卡' }).click()
    await expect.poll(() => saveCalls.some(c => c.artifactId === 'art-table' && c.body.as === 'concept')).toBe(true)

    // Verify plain Markdown answer one-click save (POST /artifacts -> POST /artifacts/:id/save)!
    let loseSaveResponse = true
    await page.route('**/api/groups/learning/artifacts/art-msg-a-1/save', async route => {
      if (!loseSaveResponse) return route.continue()
      loseSaveResponse = false
      await route.fetch()
      await route.fulfill({ status: 502, json: { error: '回执传输中断，请重试。' } })
    })
    const answerTurn = work.locator('.turn.assistant')
    const saveAnswer = answerTurn.getByRole('button', { name: '存为笔记' })
    await saveAnswer.click()
    await expect(answerTurn).toContainText('回执传输中断，请重试。')
    await saveAnswer.click()
    await expect.poll(() => createArtifactCalls.length).toBe(1)
    assert.equal(createArtifactCalls[0].messageId, 'a-1')
    assert.equal(createArtifactCalls[0].threadId, 'thread-1')
    const savedAnswer = () => saveCalls.filter(c => c.artifactId === 'art-msg-a-1' && c.body.as === 'note')
    await expect.poll(() => savedAnswer().length).toBe(2)
    assert.equal(savedAnswer()[0].body.opId, savedAnswer()[1].body.opId)
    await expect(answerTurn.locator('.wb-action-card').filter({ hasText: '已保存为新笔记' })).toHaveCount(2)

    // Verify pending action confirm -> applied -> undo -> undone + onChanged!
    const changedBefore = await page.evaluate(() => window.__p6Test!.getState().changedCount)
    await canvas.getByRole('button', { name: '确认执行' }).click()
    await expect.poll(() => confirmCalls.length).toBe(1)
    await expect(canvas.locator('.wb-action-card').filter({ hasText: '批量归类 2 条普通笔记' })).toContainText('已生效')
    await canvas.locator('.wb-action-card').filter({ hasText: '批量归类 2 条普通笔记' }).getByRole('button', { name: '撤销' }).click()
    await expect.poll(() => undoCalls.length).toBe(1)
    await expect(canvas.locator('.wb-action-card').filter({ hasText: '批量归类 2 条普通笔记' })).toContainText('已撤销')
    assert.ok((await page.evaluate(() => window.__p6Test!.getState().changedCount)) > changedBefore)

    // Verify evidence link jump -> onVisit!
    await canvas.getByRole('button', { name: '《劝学》借舟楫句' }).click()
    await expect.poll(async () => (await page.evaluate(() => window.__p6Test!.getState().visited)).some(v => v.kind === 'reader')).toBe(true)

    // Verify new RewritePreview compare: impact stats + accept calls onApply!
    const compareBox = canvas.getByLabel('改写对比')
    await expect(compareBox).toContainText('跨 2 段选区')
    await expect(compareBox).toContainText('命中词 3 处')
    await expect(compareBox).toContainText('笔记 2 条')
    await expect(compareBox).toContainText('划线 1 处')
    await compareBox.getByRole('button', { name: '采纳替换' }).click()
    await expect(compareBox.getByText('已采纳', { exact: true })).toBeVisible()
    assert.deepEqual(await page.evaluate(() => window.__p6Test!.getState().appliedPreviews), ['prev-editable'])

    // Verify desktop workspace resizer adjusts canvas width!
    const beforeWidth = await canvas.evaluate(el => el.getBoundingClientRect().width)
    const separator = work.getByRole('separator', { name: '调整对话与画布宽度' })
    await separator.focus()
    await page.keyboard.press('ArrowLeft')
    await page.keyboard.press('ArrowLeft')
    const afterWidth = await canvas.evaluate(el => el.getBoundingClientRect().width)
    assert.notEqual(Math.round(beforeWidth), Math.round(afterWidth))

    // 4. Send second turn with attached artifact -> receives blocked preview -> verify blocked disables accept!
    await work.getByRole('textbox', { name: '给 Agent 的消息' }).fill('测试受阻改写预览')
    await work.getByRole('button', { name: '发送消息' }).click()
    await expect(canvas).toContainText('跨章或含特殊排版选区不支持直接写回')
    await expect(canvas.getByLabel('改写对比').getByRole('button', { name: '采纳替换' })).toBeDisabled()
    assert.deepEqual(agentRequests[1].artifactIds, ['art-table'])
    assert.notEqual(agentRequests[1].requestId, agentRequests[0].requestId)

    // 5. Reopen history thread: destination MUST NOT fire again!
    await work.getByRole('button', { name: '新会话' }).click()
    await work.locator('.work-history').getByRole('button', { name: /比较荀子与韩愈/ }).click()
    await expect(work.locator('.turn.assistant').first()).toContainText('善假于物')
    await work.locator('.turn.assistant').first().getByRole('button', { name: '查看此回复的读本材料' }).click()
    await expect(canvas.locator('.wb-action-card').filter({ hasText: '批量归类 2 条普通笔记' })).toContainText('已撤销')
    assert.deepEqual(await page.evaluate(() => window.__p6Test!.getState().destinations), ['notes'])

    // 6. Test requestId action recovery when SSE stream breaks before 'done'!
    await work.getByRole('button', { name: '新会话' }).click()
    await work.getByRole('textbox', { name: '给 Agent 的消息' }).fill('测试中断恢复写入回执')
    await work.getByRole('button', { name: '发送消息' }).click()
    await expect(work).toContainText('已恢复中断前提交的操作回执')
    await expect(work).toContainText('已记住偏好：对比时附页码')
    assert.equal(recoveryQueries.length, 1)
    assert.equal(recoveryQueries[0], agentRequests[2].requestId)

    // 7. Test coordinator-exported SavedArtifact & ReportGraphView!
    await page.evaluate(() => window.__p6Test!.showSavedArtifact('art-table'))
    await expect(page.getByLabel('已保存展示预览')).toContainText('借助舟楫舆马弥补自身限制')

    await page.evaluate(() => window.__p6Test!.openReportGraph(true))
    const rgDialog = page.getByRole('dialog', { name: /报告主干图/ })
    await expect(rgDialog).toBeVisible()
    await expect(rgDialog.locator('.wb-graph-node').first()).toBeVisible()
    await rgDialog.getByRole('button', { name: '仅看缺口' }).click()
    await expect(rgDialog.locator('.wb-graph-node.is-gap').first()).toBeVisible()
    await rgDialog.getByRole('button', { name: '完整主干' }).click()
    await rgDialog.locator('.wb-graph-node.is-cite').first().click()
    await rgDialog.getByRole('button', { name: '核验原文出处' }).click()
    await rgDialog.getByRole('button', { name: '关闭报告主干图' }).click()
    assert.equal(await page.evaluate(() => window.__p6Test!.getState().reportGraphClosed), 1)

    // 8. Narrow mobile 390px responsiveness check (workspace mobile pane switcher + zero horizontal overflow!)
    await page.evaluate(() => window.__p6Test!.showSavedArtifact(''))
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(work.getByRole('button', { name: '展示画布' })).toBeVisible()
    await work.getByRole('button', { name: '展示画布' }).click()
    await expect(work.getByLabel('读本材料')).toBeVisible()
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390)

    await work.getByRole('button', { name: '精读对话' }).click()
    await expect(work.getByRole('textbox', { name: '给 Agent 的消息' })).toBeVisible()
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390)

    // Side panel at 390px
    await page.evaluate(() => window.__p6Test!.setKind('side'))
    await expect(page.getByLabel('精读 Agent', { exact: true })).toBeVisible()
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390)

    const reader = await context.newPage()
    reader.on('pageerror', error => pageErrors.push(error.message))
    await reader.goto(`${base}/#read/learning`)
    const firstBlock = reader.locator('[data-reading-block="opening"] [data-reading-text]')
    await firstBlock.evaluate(first => {
      const last = document.querySelector('[data-reading-block="decision"] [data-reading-text]')
      if (!first.firstChild || !last?.firstChild) throw new Error('缺少选区首尾正文')
      const range = document.createRange()
      range.setStart(first.firstChild, 1)
      range.setEnd(last.firstChild, 3)
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
    })
    await reader.getByRole('button', { name: '改写', exact: true }).click()
    const readerSide = reader.getByLabel('精读 Agent', { exact: true })
    await expect(readerSide).toContainText('共 2 段')
    await readerSide.getByRole('textbox', { name: '给 Agent 的消息' }).fill('生产入口精读验收')
    await readerSide.locator('form button[type="submit"]').click()
    const readerGraph = reader.getByRole('dialog', { name: /报告主干图/ })
    await expect(readerGraph).toBeVisible()
    assert.deepEqual(agentRequests.at(-1)?.range?.parts, [
      { ...part1, from: 1, to: group.chapters[0].blocks[0].text.length, text: group.chapters[0].blocks[0].text.slice(1) },
      { ...part2, to: 3, text: part2.text.slice(0, 3) },
    ])
    assert.equal(agentRequests.at(-1)?.intent, 'rewrite')
    await readerGraph.locator('.wb-graph-node.is-cite').first().click()
    await readerGraph.getByRole('button', { name: '核验原文出处' }).click()
    const sourceDialog = reader.getByRole('dialog', { name: '原文核验' })
    await expect(sourceDialog.locator('mark')).toBeVisible()
    await sourceDialog.getByRole('button', { name: '关闭原文核验' }).click()
    await readerGraph.getByRole('button', { name: '关闭报告主干图' }).click()
    const preview = readerSide.getByLabel('改写对比')
    await preview.getByRole('button', { name: '采纳替换' }).click()
    await expect(preview.getByText('已采纳', { exact: true })).toBeVisible()
    assert.equal(rewriteCalls[0]?.previewId, 'prev-editable')
    assert.match(rewriteCalls[0]?.opId ?? '', /^[0-9a-f-]{36}$/)
    assert.equal(await reader.evaluate(() => document.documentElement.scrollWidth), 1330)
    await reader.setViewportSize({ width: 390, height: 844 })
    await expect(readerSide.getByRole('textbox', { name: '给 Agent 的消息' })).toBeVisible()
    assert.equal(await reader.evaluate(() => document.documentElement.scrollWidth), 390)

    assert.deepEqual(externalRequests, [], `禁止外部网络请求，发现: ${externalRequests.join(', ')}`)
    assert.deepEqual(pageErrors, [], `页面报错: ${pageErrors.join('; ')}`)
  } finally {
    await browser?.close()
    await new Promise<void>(resolve => frontend.close(() => resolve()))
    await vite.close()
    await app.close()
    await rm(temp, { recursive: true, force: true })
  }
})
