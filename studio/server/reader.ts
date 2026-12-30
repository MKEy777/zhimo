import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { FastifyInstance } from 'fastify'
import type { Paragraph, ReadingBundle, ReadingPosition } from '../shared/types.js'
import { registerArchiveAccess } from './archive-access/index.js'
import { registerRewrites, replayRewrites } from './rewrites/index.js'

const address = z.object({chapterId: z.string(), blockId: z.string()})
const position = address.extend({offset: z.number().int().nonnegative(), percent: z.number().min(0).max(100),
  relativeTop: z.number().optional().catch(undefined),
  sampledAt: z.number().int().nonnegative().optional()})
const replacement = z.string().min(1).max(20000).regex(/^[^\r\n\u2028\u2029]+$/).refine(value => Boolean(value.trim()))
const revision = address.extend({original: z.string(), replacement})
const revert = revision.pick({chapterId: true, blockId: true, original: true})
const digest = (text: string) => createHash('sha256').update(text).digest('hex')

export function parseSavedReadingPosition(value: string) {
  try { return position.safeParse(JSON.parse(value)).data ?? null }
  catch { return null }
}

function editable(block: Paragraph) {
  return block.kind === 'p' && !block.annotated && !block.citations.length &&
    (!block.markdown || block.markdown === block.text)
}

function replaceText(block: Paragraph, text: string): Paragraph {
  // Preserve marks only in unmodified spans, including their immediate word boundaries.
  const limit = Math.min(block.text.length, text.length)
  let left = 0
  let right = 0
  while (left < limit && block.text[left] === text[left]) left++
  while (right < limit - left && block.text.at(-1 - right) === text.at(-1 - right)) right++
  const delta = text.length - block.text.length
  const terms = block.terms.flatMap(term => {
    if (term.to < left) return [term]
    if (term.from > block.text.length - right) return [{...term, from: term.from + delta, to: term.to + delta}]
    return []
  })
  return {...block, text, terms, edited: true, markdown: undefined}
}

export function registerReader(app: FastifyInstance, db: DatabaseSync, bundles: ReadingBundle[],
  annotated?: (id: string, chapter: string, block: string) => boolean,
  onInstall?: (bundle: ReadingBundle) => void) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS reading_position (
      volume TEXT PRIMARY KEY, location TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS paragraph_edit (
      volume TEXT NOT NULL, chapter TEXT NOT NULL, block TEXT NOT NULL,
      base TEXT NOT NULL, replacement TEXT NOT NULL,
      PRIMARY KEY(volume, chapter, block)
    );
  `)
  const library = new Map<string, ReadingBundle>()
  const originals = new Map<string, Paragraph>()
  const groupKey = (volume:string, chapter:string, block:string) => JSON.stringify([volume, chapter, block])
  const progress = db.prepare('SELECT location FROM reading_position WHERE volume = ?')
  const changes = db.prepare('SELECT chapter, block, base, replacement FROM paragraph_edit WHERE volume = ?')
  function savedPosition(id: string) {
    const row = progress.get(id)
    if (!row) return
    return parseSavedReadingPosition(String(row.location))
  }
  function install(bundle: ReadingBundle) {
    const initial = bundle.group
    if (library.has(initial.id)) throw new Error('书组编号重复')
    // Early reader editions used "edited" for an editorial correction. Only
    // paragraph_edit can activate the reader's undo action on installation.
    for (const chapter of initial.chapters) for (const block of chapter.blocks) {
      if (initial.format === 'reader' && block.edited) block.revised = true
      delete block.edited
    }
    for (const row of changes.all(initial.id)) {
      const chapter = initial.chapters.find(ch => ch.id === row.chapter)
      const i = chapter?.blocks.findIndex(block => block.id === row.block) ?? -1
      if (!chapter || i < 0) continue
      const block = chapter.blocks[i]
      if (!editable(block) || digest(block.text) !== row.base) continue
      originals.set(groupKey(initial.id, chapter.id, block.id), block)
      chapter.blocks[i] = replaceText(block, String(row.replacement))
    }
    onInstall?.(bundle)
    replayRewrites(db, bundle)
    const { group } = bundle
    library.set(group.id, bundle)
    const pos = savedPosition(group.id)
    if (pos === undefined) return
    const chapter = (pos && group.chapters.find(ch => ch.id === pos.chapterId && ch.blocks.length)) || group.chapters.find(ch => ch.blocks.length)
    const match = pos && chapter?.id === pos.chapterId && chapter.blocks.find(b => b.id === pos.blockId)
    const block = match || chapter?.blocks[0]
    if (!match || pos.offset > match.text.length) group.progressAdjusted = true
    if (chapter && block) group.progress = { chapterId: chapter.id, blockId: block.id,
      offset: match ? Math.min(block.text.length, pos.offset) : 0,
      percent: match ? pos.percent : 0,
      ...(match && pos.offset <= match.text.length && pos.relativeTop !== undefined ? { relativeTop: pos.relativeTop } : {}) }
  }
  function remove(id: string) {
    if (!library.delete(id)) return
    const prefix = '[' + JSON.stringify(id) + ','
    for (const key of originals.keys()) if (key.startsWith(prefix)) originals.delete(key)
  }
  const getBundle = (id: string) => library.get(id)
  const preview = registerRewrites(app, db, getBundle)
  for (const bundle of bundles) install(bundle)
  const putProgress = db.prepare('INSERT OR REPLACE INTO reading_position VALUES (?, ?)')
  const saveEdit = db.prepare('INSERT OR REPLACE INTO paragraph_edit VALUES (?, ?, ?, ?, ?)')
  const clearEdit = db.prepare('DELETE FROM paragraph_edit WHERE volume=? AND chapter=? AND block=?')
  const missing = {error:'找不到这份阅读资料，请返回书架重试。'}
  type WithGroup = { Params: {groupId: string} }
  app.get('/api/groups', async () => Array.from(library.values(), ({group}) => {
    const { id, title, description, sample, books, chapters, progress, light, format, incomplete, gaps, hasResearch } = group
    return { id, title, description, sample, light, format, incomplete, gaps, books, progress,
      ...(hasResearch ? { hasResearch: true } : {}),
      chapters: chapters.map(({id,title}) => ({id,title})) }
  }))
  app.get<WithGroup>('/api/groups/:groupId', async (req, res) =>
    getBundle(req.params.groupId)?.group ?? res.code(404).send(missing))

  app.get<{ Params: {groupId: string; sourceId: string}; Querystring: {at?: string} }>(
    '/api/groups/:groupId/sources/:sourceId', async (req, res) => {
      const doc = getBundle(req.params.groupId)?.sources.find(d => d.id === req.params.sourceId)
      if (!doc) return res.code(404).send(missing)
      const { blocks, ...meta } = doc
      const at = Number(req.query.at ?? 0)
      if (!Number.isInteger(at) || at < 0 || at >= blocks.length) return res.code(400).send({error:'原文位置超出范围'})
      const start = Math.max(0, at - 16)
      return {...meta, total:blocks.length, start, blocks: blocks.slice(start, at + 17)}
    })
  app.put<WithGroup>('/api/groups/:groupId/progress', async (req, res) => {
    const group = getBundle(req.params.groupId)?.group
    if (!group) return res.code(404).send(missing)
    const pos = position.safeParse(req.body).data
    const target = pos && group.chapters.find(ch => ch.id === pos.chapterId)?.blocks.find(b => b.id === pos.blockId)
    if (!pos || !target || pos.offset > target.text.length)
      return res.code(400).send({error:'无法定位阅读位置'})
    const { sampledAt, ...place } = pos
    const prior = savedPosition(group.id)?.sampledAt
    const now = Date.now()
    if (sampledAt !== undefined && prior && prior <= now && sampledAt < prior) return group.progress
    putProgress.run(group.id, JSON.stringify({ ...place, sampledAt: Math.min(now, sampledAt ?? now) }))
    delete group.progressAdjusted
    group.progress = place
    return place
  })
  for (const operation of ['replace','undo']) {
    app.post<WithGroup>('/api/groups/:groupId/' + operation, async (req, res) => {
      const group = getBundle(req.params.groupId)?.group
      if (!group) return res.code(404).send(missing)
      const edit = (operation === 'undo' ? revert : revision).safeParse(req.body).data
      if (!edit) return res.code(400).send({error:'请一次改写一个普通段落。'})
      const chapter = group.chapters.find(ch => ch.id === edit.chapterId)
      const index = chapter?.blocks.findIndex(b => b.id === edit.blockId) ?? -1
      if (!chapter || index < 0) return res.code(404).send(missing)
      const current = chapter.blocks[index]
      if (current.text !== edit.original) return res.code(409).send({error:'段落内容已变化，请刷新后重新预览。'})
      if (current.rewriteId)
        return res.code(409).send({error:'此段已有多段改写版本，请使用改写预览或版本撤销。'})
      if (annotated?.(group.id, chapter.id, current.id))
        return res.code(409).send({error:'本段已关联划线或笔记。请先在笔记中处理关联，原摘录会保留。'})
      const key = groupKey(group.id, chapter.id, current.id)
      const base = originals.get(key)
      if (operation === 'undo') {
        if (!base) return res.code(409).send({error:'本段没有可以撤销的改写。'})
        clearEdit.run(group.id, chapter.id, current.id)
        originals.delete(key)
        chapter.blocks[index] = base
        return base
      }
      if (!editable(current) || !('replacement' in edit) || typeof edit.replacement !== 'string') {
        return res.code(409).send({error:'含批注、引文或特殊排版的段落仅供预览。'})
      }
      if (edit.replacement === current.text) return res.code(400).send({error:'改写与原文相同。'})
      if (base) return res.code(409).send({error:'本段已有改写，撤销后可重新采纳。'})
      const changed = replaceText(current, edit.replacement)
      saveEdit.run(group.id, chapter.id, current.id, digest(current.text), changed.text)
      originals.set(key, current)
      chapter.blocks[index] = changed
      return changed
    })
  }
  registerArchiveAccess(app, getBundle)
  const listGroups = () => Array.from(library.values(), ({ group }) => ({ id: group.id, title: group.title }))
  return Object.assign(getBundle, { install, remove, size: () => library.size, listGroups, preview })
}
