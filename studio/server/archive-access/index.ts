import type { FastifyInstance } from 'fastify'
import type { ResearchKind } from '../../shared/archive.js'
import type { ReadingBundle } from '../../shared/types.js'
import {
  archiveEntryFile,
  archiveFiles,
  isResearchKind,
  researchDetail,
  researchIndex,
} from './markdown.js'
import { writeZip } from './zip.js'

const missing = '找不到这份阅读资料，请返回书架重试。'
const noArchive = '这份阅读资料还没有研究档案。'
const unreadable = '这份阅读资料的研究档案无法读取。'
const badKind = '研究类型不正确。'
const badPair = '请同时提供研究类型和条目编号。'
const badQuery = '请求参数不正确。'
const missingEntry = '找不到这条研究资料。'
const readFailed = '研究资料暂时无法读取，请稍后再试。'
const exportFailed = '研究资料暂时无法导出，请稍后再试。'

type GetBundle = (id: string) => ReadingBundle | undefined

function readableArchive(bundle: ReadingBundle | undefined) {
  if (!bundle) return { ok: false as const, error: missing, status: 404 as const }
  const archive = bundle.researchArchive
  if (!archive) return { ok: false as const, error: noArchive, status: 404 as const }
  if (archive.version !== 1 || !Array.isArray(archive.entries) || !Array.isArray(archive.findings) ||
    !archive.coverage || !archive.citations) return { ok: false as const, error: unreadable, status: 404 as const }
  return { ok: true as const, bundle, archive }
}

function queryField(value: unknown) {
  if (value == null || value === '') return { state: 'empty' as const }
  if (typeof value === 'string') return { state: 'text' as const, text: value }
  return { state: 'bad' as const }
}

function disposition(filename: string, ascii: string) {
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`
}

export function registerArchiveAccess(app: FastifyInstance, getBundle: GetBundle) {
  app.get<{ Params: { groupId: string } }>('/api/groups/:groupId/research', async (req, res) => {
    try {
      const loaded = readableArchive(getBundle(req.params.groupId))
      if (!loaded.ok) return res.code(loaded.status).send({ error: loaded.error })
      return researchIndex(loaded.archive)
    } catch {
      return res.code(500).send({ error: readFailed })
    }
  })

  app.get<{ Params: { groupId: string }, Querystring: { kind?: string, entryId?: string } }>(
    '/api/groups/:groupId/research/export', async (req, res) => {
      try {
        const loaded = readableArchive(getBundle(req.params.groupId))
        if (!loaded.ok) return res.code(loaded.status).send({ error: loaded.error })
        const kind = queryField(req.query.kind)
        const entryId = queryField(req.query.entryId)
        if (kind.state === 'bad' || entryId.state === 'bad') return res.code(400).send({ error: badQuery })
        res.header('Cache-Control', 'private, no-store')
        if (kind.state === 'empty' && entryId.state === 'empty') {
          const packed = archiveFiles(loaded.bundle)
          const bytes = await writeZip(packed.files.map(file => (
            file.directory ? { path: file.path, directory: true } : { path: file.path, text: file.text }
          )))
          return res.header('Content-Type', 'application/zip')
            .header('Content-Disposition', disposition(packed.name, 'research.zip'))
            .header('Content-Length', String(bytes.length))
            .send(bytes)
        }
        if (kind.state !== 'text' || entryId.state !== 'text') return res.code(400).send({ error: badPair })
        if (!isResearchKind(kind.text)) return res.code(400).send({ error: badKind })
        const file = archiveEntryFile(loaded.bundle, kind.text, entryId.text)
        if (!file) return res.code(404).send({ error: missingEntry })
        return res.header('Content-Type', 'text/markdown; charset=utf-8')
          .header('Content-Disposition', disposition(file.filename, 'research.md'))
          .send(file.text)
      } catch {
        return res.code(500).send({ error: exportFailed })
      }
    })

  app.get<{ Params: { groupId: string, kind: string, entryId: string } }>(
    '/api/groups/:groupId/research/:kind/:entryId', async (req, res) => {
      try {
        const loaded = readableArchive(getBundle(req.params.groupId))
        if (!loaded.ok) return res.code(loaded.status).send({ error: loaded.error })
        if (!isResearchKind(req.params.kind)) return res.code(400).send({ error: badKind })
        const detail = researchDetail(loaded.bundle, req.params.kind as ResearchKind, req.params.entryId)
        if (!detail) return res.code(404).send({ error: missingEntry })
        return detail
      } catch {
        return res.code(500).send({ error: readFailed })
      }
    })
}
