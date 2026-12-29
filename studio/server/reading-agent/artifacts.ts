import { randomUUID } from 'node:crypto'
import { Worker } from 'node:worker_threads'
import katex from 'katex'
import type { DatabaseSync } from 'node:sqlite'
import { validRange, type ReadingTarget } from '../../shared/location.js'
import type { ReadingBundle } from '../../shared/types.js'
import type { Artifact, ArtifactContent, ArtifactGraph, PassageRange, SourceImageRef } from '../../shared/workbench.js'
import { isLiveOrdinaryNote, type TurnNotePermission } from './privacy.js'
import { validateSourceImageRef } from './search.js'

const MAX_ARTIFACT_TEXT = 40_000
const MAX_MERMAID_TEXT = 20_000
const MAX_MATH_TEXT = 8_000
const MAX_TABLE_COLS = 20
const MAX_TABLE_ROWS = 200
const MAX_GRAPH_NODES = 120
const MAX_GRAPH_EDGES = 300

const MERMAID_HEADER_RE = /^(?:(?:flowchart|graph)\s+(?:TD|TB|BT|RL|LR)\b|sequenceDiagram\b|classDiagram(?:-v2)?\b|stateDiagram(?:-v2)?\b|erDiagram\b|gantt\b|pie(?:\s+showData)?\b|mindmap\b|timeline\b|gitGraph\b|quadrantChart\b|journey\b|xychart-beta\b)/u
const UNSAFE_MERMAID_RE = /<script\b|javascript:|data:text\/html|%%\s*\{|^\s*click\b/imu

function scrubText(text: string, secret: string): string {
  return secret ? text.replaceAll(secret, '〔凭据已隐藏〕') : text
}

export async function validateMermaidSyntax(raw: string, signal?: AbortSignal): Promise<
  { ok: true; text: string } | { ok: false; reason: string }
> {
  const text = raw.trim()
  if (!text || text.length > MAX_MERMAID_TEXT) return { ok: false, reason: 'Mermaid 内容为空或过长。' }
  if (UNSAFE_MERMAID_RE.test(text)) return { ok: false, reason: 'Mermaid 不支持自定义配置、点击指令或脚本。' }
  if (!MERMAID_HEADER_RE.test(text)) return { ok: false, reason: '请直接提交 Mermaid 语法，例如以 flowchart TD 开头。' }

  const development = import.meta.url.endsWith('.ts')
  const filename = new URL(development ? './mermaid-worker.ts' : './mermaid-worker.js', import.meta.url)
  const timeout = AbortSignal.timeout(10000)
  const cancellation = signal ? AbortSignal.any([signal, timeout]) : timeout
  cancellation.throwIfAborted()
  const parsed = await new Promise<{ ok: boolean; reason?: string }>((resolve, reject) => {
    const worker = new Worker(filename, {
      workerData: text,
      execArgv: development ? ['--import', import.meta.resolve('tsx')] : [],
      resourceLimits: { maxOldGenerationSizeMb: 256, stackSizeMb: 8 },
    })
    const abort = () => { void worker.terminate(); reject(cancellation.reason) }
    cancellation.addEventListener('abort', abort, { once: true })
    worker.once('message', resolve)
    worker.once('error', reject)
    worker.once('exit', () => reject(new Error('图表校验未完成。')))
    worker.once('exit', () => cancellation.removeEventListener('abort', abort))
  }).catch(() => {
    signal?.throwIfAborted()
    return { ok: false, reason: '图表语法校验未完成。' }
  })
  return parsed.ok ? { ok: true, text } : { ok: false, reason: `Mermaid 校验失败：${parsed.reason ?? '图表语法无效'}。` }
}

export function validateMathSyntax(raw: string): { ok: true; text: string } | { ok: false; reason: string } {
  const trimmed = raw.trim()
  if (!trimmed) return { ok: false, reason: '公式内容不能为空。' }
  if (trimmed.length > MAX_MATH_TEXT) return { ok: false, reason: '公式内容过长。' }
  const expr = trimmed.replace(/^\$\$([\s\S]+)\$\$$/u, '$1').replace(/^\$([\s\S]+)\$$/u, '$1').trim()
  if (!expr) return { ok: false, reason: '公式主体不能为空。' }
  try {
    katex.renderToString(expr, { throwOnError: true, displayMode: true, strict: false })
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 160) : 'LaTeX 公式语法无效'
    return { ok: false, reason: `KaTeX 公式语法校验失败：${detail}` }
  }
  return { ok: true, text: expr }
}

export function validateReadingTarget(
  db: DatabaseSync,
  bundle: ReadingBundle,
  target: ReadingTarget,
  notePermission?: TurnNotePermission,
): { ok: true } | { ok: false; reason: string } {
  if (target.kind === 'reader') {
    const ch = bundle.group.chapters.find(c => c.id === target.chapterId)
    const blk = ch?.blocks.find(b => b.id === target.blockId)
    if (!ch || !blk) return { ok: false, reason: `读本定位不存在（${target.chapterId}/${target.blockId}）。` }
    if (!validRange(blk.text, target.from, target.to, target.text)) {
      return { ok: false, reason: '读本文字定位范围与当前正文不符。' }
    }
    return { ok: true }
  }
  if (target.kind === 'block') {
    const ch = bundle.group.chapters.find(c => c.id === target.chapterId)
    const blk = ch?.blocks.find(b => b.id === target.blockId)
    if (!ch || !blk) return { ok: false, reason: `读本段落不存在（${target.chapterId}/${target.blockId}）。` }
    return { ok: true }
  }
  if (target.kind === 'source') {
    const src = bundle.sources.find(s => s.id === target.sourceId)
    const blk = src?.blocks[target.block]
    if (!src || !blk) return { ok: false, reason: `原著段落不存在（${target.sourceId}#${target.block}）。` }
    if (!validRange(blk.text, target.from, target.to, target.text)) {
      return { ok: false, reason: '原著文字定位范围与原稿不符。' }
    }
    return { ok: true }
  }
  if (target.kind === 'concept') {
    if (!bundle.group.concepts.some(c => c.id === target.conceptId)) {
      return { ok: false, reason: `概念词卡不存在（${target.conceptId}）。` }
    }
    return { ok: true }
  }
  if (target.kind === 'note') {
    if (!notePermission || notePermission.disabled) {
      return { ok: false, reason: '当前未开启笔记权限，不能定位到笔记。' }
    }
    if (!notePermission.canSearch && !notePermission.attachedIds.has(target.id)) {
      return { ok: false, reason: '该笔记未获本轮授权，不能定位。' }
    }
    if (!isLiveOrdinaryNote(db, bundle.group.id, target.id)) {
      return { ok: false, reason: '该笔记不存在、属于其他书组，或已设为私密/移入回收站。' }
    }
    return { ok: true }
  }
  return { ok: false, reason: '不支持的定位类型。' }
}

export async function validateAndBuildArtifact(input: {
  db: DatabaseSync
  dataDir: string
  bundle: ReadingBundle
  title: string
  content: ArtifactContent
  citations?: string[]
  range?: PassageRange
  verifiedCitations: Set<string>
  notePermission?: TurnNotePermission
  secretKey: string
  signal?: AbortSignal
}): Promise<{ ok: true; artifact: Artifact } | { ok: false; reason: string; structural: boolean }> {
  const { db, dataDir, bundle, content, range, verifiedCitations, notePermission, secretKey } = input
  const title = scrubText(input.title.trim(), secretKey)
  if (!title || title.length > 200) {
    return { ok: false, reason: '展示对象标题不能为空且需控制在 200 字以内。', structural: true }
  }

  const validCites: string[] = []
  for (const cid of input.citations ?? []) {
    if (verifiedCitations.has(cid) || Object.hasOwn(bundle.group.citations, cid)) {
      if (!validCites.includes(cid)) validCites.push(cid)
    }
  }

  if (content.kind === 'markdown') {
    const text = scrubText(content.text.trim(), secretKey)
    if (!text) return { ok: false, reason: 'Markdown 内容不能为空。', structural: true }
    if (text.length > MAX_ARTIFACT_TEXT) return { ok: false, reason: 'Markdown 内容过长。', structural: true }
    return {
      ok: true,
      artifact: { id: randomUUID(), title, content: { kind: 'markdown', text }, citations: validCites, ...(range ? { range } : {}) },
    }
  }

  if (content.kind === 'math') {
    const checked = validateMathSyntax(scrubText(content.text, secretKey))
    if (!checked.ok) return { ok: false, reason: checked.reason, structural: true }
    return {
      ok: true,
      artifact: { id: randomUUID(), title, content: { kind: 'math', text: checked.text }, citations: validCites, ...(range ? { range } : {}) },
    }
  }

  if (content.kind === 'mermaid') {
    const checked = await validateMermaidSyntax(scrubText(content.text, secretKey), input.signal)
    if (!checked.ok) return { ok: false, reason: checked.reason, structural: true }
    return {
      ok: true,
      artifact: { id: randomUUID(), title, content: { kind: 'mermaid', text: checked.text }, citations: validCites, ...(range ? { range } : {}) },
    }
  }

  if (content.kind === 'table') {
    const columns = content.columns.map(col => scrubText(col.trim(), secretKey))
    if (!columns.length || columns.length > MAX_TABLE_COLS || columns.some(col => !col)) {
      return { ok: false, reason: `表格必须包含 1–${MAX_TABLE_COLS} 个非空列名。`, structural: true }
    }
    if (!content.rows.length || content.rows.length > MAX_TABLE_ROWS) {
      return { ok: false, reason: `表格必须包含 1–${MAX_TABLE_ROWS} 行数据。`, structural: true }
    }
    const rows: string[][] = []
    for (let i = 0; i < content.rows.length; i++) {
      const row = content.rows[i]
      if (!Array.isArray(row) || row.length !== columns.length) {
        return {
          ok: false,
          reason: `表格第 ${i + 1} 行的列数（${Array.isArray(row) ? row.length : 0}）与表头列数（${columns.length}）不一致。`,
          structural: true,
        }
      }
      rows.push(row.map(cell => scrubText(String(cell), secretKey)))
    }
    return {
      ok: true,
      artifact: { id: randomUUID(), title, content: { kind: 'table', columns, rows }, citations: validCites, ...(range ? { range } : {}) },
    }
  }

  if (content.kind === 'graph') {
    const graph = content.graph
    if (!graph?.nodes?.length || graph.nodes.length > MAX_GRAPH_NODES) {
      return { ok: false, reason: `关系图必须包含 1–${MAX_GRAPH_NODES} 个节点。`, structural: true }
    }
    if ((graph.edges?.length ?? 0) > MAX_GRAPH_EDGES) {
      return { ok: false, reason: `关系图连线不能超过 ${MAX_GRAPH_EDGES} 条。`, structural: true }
    }
    const nodeIds = new Set<string>()
    const cleanNodes: ArtifactGraph['nodes'] = []
    for (const node of graph.nodes) {
      const id = node.id.trim()
      const label = scrubText(node.label.trim(), secretKey)
      if (!id || !label) {
        return { ok: false, reason: '关系图每个节点都必须包含非空 id 与 label。', structural: true }
      }
      if (nodeIds.has(id)) {
        return { ok: false, reason: `关系图存在重复节点 id：${id}。`, structural: true }
      }
      if (node.target) {
        const checked = validateReadingTarget(db, bundle, node.target, notePermission)
        if (!checked.ok) return { ok: false, reason: `节点 ${id} 定位无效：${checked.reason}`, structural: true }
      }
      let citationId: string | undefined
      if (node.citationId) {
        if (!verifiedCitations.has(node.citationId) && !Object.hasOwn(bundle.group.citations, node.citationId)) {
          return { ok: false, reason: `节点 ${id} 引用的出处编号 ${node.citationId} 未经核验。`, structural: true }
        }
        citationId = node.citationId
      }
      nodeIds.add(id)
      cleanNodes.push({
        id,
        label,
        ...(node.target ? { target: node.target } : {}),
        ...(citationId ? { citationId } : {}),
      })
    }
    const cleanEdges: ArtifactGraph['edges'] = []
    for (const edge of graph.edges ?? []) {
      const from = edge.from.trim()
      const to = edge.to.trim()
      if (!nodeIds.has(from) || !nodeIds.has(to)) {
        return { ok: false, reason: `关系图连线引用了不存在的节点（${from} -> ${to}）。`, structural: true }
      }
      cleanEdges.push({
        from,
        to,
        ...(edge.label?.trim() ? { label: scrubText(edge.label.trim(), secretKey) } : {}),
      })
    }
    return {
      ok: true,
      artifact: {
        id: randomUUID(),
        title,
        content: { kind: 'graph', graph: { nodes: cleanNodes, edges: cleanEdges } },
        citations: validCites,
        ...(range ? { range } : {}),
      },
    }
  }

  if (content.kind === 'image') {
    const rawImage = content.image as SourceImageRef & Record<string, unknown>
    const allowedKeys = new Set(['sourceId', 'page', 'block', 'image'])
    for (const key of Object.keys(rawImage)) {
      if (!allowedKeys.has(key)) {
        return { ok: false, reason: `图片引用包含不允许的字段 ${key}，仅允许本地 sourceId、page 或 block/image 索引。`, structural: true }
      }
    }
    const checked = await validateSourceImageRef(db, dataDir, bundle, rawImage, input.signal)
    if (!checked.ok) return { ok: false, reason: checked.reason, structural: true }
    return {
      ok: true,
      artifact: {
        id: randomUUID(),
        title,
        content: { kind: 'image', image: checked.ref },
        citations: validCites,
        ...(range ? { range } : {}),
      },
    }
  }

  return { ok: false, reason: '不支持的展示对象类型。', structural: true }
}
