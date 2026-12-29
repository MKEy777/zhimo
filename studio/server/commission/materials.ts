import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { lstat, mkdir, readdir, rm } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { manuscriptLimitMiB, type Issue, type Material, type SourceBlock } from '../../shared/commission.js'
import { AgentProblem } from '../agent/problem.js'
import { inspectBook } from '../ingest/index.js'
import { conflict, digest, includeBook, type Job, type Store } from './store.js'

export function materialOf(job: Job, id: string) {
  const book = job.materials.find(item => item.id === id)
  if (!book) throw new AgentProblem(404, '当前书组没有这份书稿。')
  return book
}

export function editable(job: Job) {
  if (!['draft', 'needs_material'].includes(job.status) &&
      !(job.status === 'preparing' && job.stage === 'inspect')) conflict('请先返回材料编辑。')
}

export function updateInspection(job: Job) {
  job.stage = 'inspect'
  job.total = job.materials.length
  job.completed = job.materials.filter(item => item.status !== 'inspecting').length
  if (job.completed < job.total) {
    job.status = 'preparing'
    job.detail = '正在本机检查书稿…'
  } else if (job.materials.some(book => book.status !== 'skipped' && book.issues.some(item => !item.decision))) {
    job.status = 'needs_material'
    job.detail = '请处理标记的书稿或页面。'
  } else {
    job.status = 'draft'
    job.detail = job.materials.some(includeBook) ? '书稿检查完毕，可以拟定研究计划。' : '请添加可用的书稿。'
  }
}

export function decide(book: Material, id: string, decision: NonNullable<Issue['decision']>) {
  const issue = book.issues.find(item => item.id === id)
  if (!issue) conflict('此问题已处理或书稿已更换。')
  if (decision === 'ocr' && (!issue.page || !['ocr', 'quality'].includes(issue.kind))) conflict('此处无法使用 OCR。')
  if (issue.kind === 'invalid' && decision !== 'skip') conflict('请替换、重试或跳过无法解析的书稿。')
  if (decision === 'keep' && issue.kind === 'ocr') conflict('此页没有文本，请选择识别或跳过。')
  issue.decision = decision
  if (issue.page) book.recognized = book.recognized.filter(page => page !== issue.page)
  book.status = book.issues.some(item => !item.page && item.decision === 'skip') ? 'skipped' : 'ready'
}

export function bookPath(directory: string, job: Job, bookId: string) {
  return join(directory, 'materials', job.id, bookId)
}

export async function upload(store: Store, directory: string, id: string, name: string, file: Readable, replace?: string, operationId?: string) {
  const receipt = operationId && `upload:${operationId}`
  const before = store.get(id)
  if (receipt && store.hasAction(id, receipt)) {
    file.resume()
    return before
  }
  editable(before)
  if (replace) materialOf(before, replace)
  const bookId = randomUUID()
  const path = bookPath(directory, before, bookId)
  const root = join(directory, 'materials')
  const temporary = join(root, `.upload-${bookId}.partial`)
  const pending = join(root, `.upload-${id}_${bookId}.pending`)
  await mkdir(root, { recursive: true })
  const hash = createHash('sha256')
  const limit = manuscriptLimitMiB(extname(name).slice(1).toLowerCase())
  let size = 0
  let moved = false
  let removeMarker = false
  try {
    await pipeline(file, async function* (chunks) {
      for await (const chunk of chunks) {
        size += chunk.length
        if (size > limit * 1024 ** 2) throw new AgentProblem(413, '此格式的单份书稿请控制在 ' + limit + ' MiB 以内。')
        hash.update(chunk)
        yield chunk
      }
    }, createWriteStream(temporary, { flags: 'wx' }))
    const job = store.get(id)
    if (receipt && store.hasAction(id, receipt)) return job
    if (!size) throw new AgentProblem(422, '文件为空，请重新选择。')
    editable(job)
    const book: Material = {
      id: bookId, name: basename(name), title: basename(name).replace(/\.[^.]+$/, '') || '未命名书稿',
      author: '', format: name.split('.').at(-1)?.toLowerCase() ?? '', status: 'inspecting',
      characters: 0, issues: [], recognized: [],
    }
    if (replace) job.materials.splice(job.materials.indexOf(materialOf(job, replace)), 1, book)
    else job.materials.push(book)
    updateInspection(job)
    // Keep in-flight bytes outside the job so discarding it cannot race with a late upload.
    mkdirSync(join(root, id), { recursive: true })
    // Leave a pointer to the promoted file if the process stops before SQLite commits.
    writeFileSync(pending, '', { flag: 'wx' })
    removeMarker = true
    renameSync(temporary, path)
    moved = true
    store.save(job, () => {
      if (replace) store.db.prepare('DELETE FROM manuscript WHERE job=? AND id=?').run(id, replace)
      store.db.prepare('INSERT INTO manuscript(job,id,hash) VALUES(?,?,?)').run(id, bookId, hash.digest('hex'))
      if (receipt) store.recordAction(id, receipt)
    })
    if (replace) await rm(bookPath(directory, job, replace), { force: true }).catch(() => {})
    return job
  } catch (error) {
    if (moved) await rm(path, { force: true }).catch(() => { removeMarker = false })
    throw error
  } finally {
    if (!moved) await rm(temporary, { force: true }).catch(() => {})
    if (removeMarker) await rm(pending, { force: true }).catch(() => {})
  }
}

const uuidPath = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}'
const partialName = new RegExp(`^\\.upload-${uuidPath}\\.partial$`)
const pendingName = new RegExp(`^\\.upload-(${uuidPath})_(${uuidPath})\\.pending$`)

export async function cleanInterruptedUploads(store: Store, directory: string) {
  const root = join(directory, 'materials')
  const entries = await readdir(root, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  for (const entry of entries) {
    if (!entry.isFile()) continue
    if (partialName.test(entry.name)) {
      await rm(join(root, entry.name), { force: true }).catch(() => {})
      continue
    }
    const receipt = pendingName.exec(entry.name)
    if (!receipt) continue
    const [, jobId, bookId] = receipt
    try {
      if (!store.db.prepare('SELECT 1 FROM manuscript WHERE job=? AND id=?').get(jobId, bookId)) {
        const parent = join(root, jobId)
        const folder = await lstat(parent).catch(error => { if (error.code !== 'ENOENT') throw error })
        if (folder?.isDirectory()) await rm(join(parent, bookId), { force: true })
      }
      await rm(join(root, entry.name), { force: true })
    } catch { /* Leave the recovery marker for the next start. */ }
  }
}

function sample(blocks: SourceBlock[]) {
  const text = blocks.map(block => block.text).join('').replace(/\s+/gu, '')
  return text.length < 80 ? '' : digest([text.slice(0, 100), text.slice(-100), text.slice(text.length / 2, text.length / 2 + 100)])
}

export async function inspect(store: Store, directory: string, job: Job, book: Material, signal: AbortSignal) {
  const result = await inspectBook(bookPath(directory, job, book.id), book.name, signal)
  signal.throwIfAborted()
  // Uploading another file while the worker parses the first one is supported.
  const latest = store.get(job.id)
  const target = materialOf(latest, book.id)
  if (target.status !== 'inspecting' || latest.status !== 'preparing') return
  const { blocks, issues, ...metadata } = result
  const signature = sample(blocks)
  const hash = store.hash(job.id, book.id)
  for (const other of latest.materials.filter(includeBook)) {
    const identical = store.hash(job.id, other.id) === hash
    const similar = other.title === metadata.title && other.author === metadata.author ||
      Boolean(signature && sample(store.source(latest, other).blocks) === signature)
    if (!identical && !similar) continue
    issues.unshift({ id: randomUUID(), kind: 'duplicate',
      message: `与《${other.title}》${identical ? '文件完全相同' : '可能是同一本书的不同版本'}。请选择保留或跳过。` })
    break
  }
  const characters = blocks.reduce((sum, block) => sum + block.text.length, 0)
  if (!characters && !issues.some(item => item.kind === 'ocr' || item.kind === 'invalid')) {
    issues.push({ id: randomUUID(), kind: 'invalid', message: '没有提取到正文，请更换书稿。' })
  }
  Object.assign(target, metadata, { characters, issues, status: issues.some(item => item.kind === 'invalid') ? 'error' : 'ready' })
  updateInspection(latest)
  latest.work.sourceFingerprint = store.fingerprint(latest)
  store.record(latest, { stage: 'inspect', bookId: book.id }, blocks, () => {
    store.db.prepare('UPDATE manuscript SET blocks=? WHERE job=? AND id=?').run(JSON.stringify(blocks), latest.id, book.id)
  })
}
