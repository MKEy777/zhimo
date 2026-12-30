import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Commission, Manuscript, Material, SourceBlock } from '../../shared/commission.js'
import type { ModelSelection, ReadingBundle } from '../../shared/types.js'
import type { ResearchMode } from '../../shared/research.js'
import type { Evidence, SectionDraft } from '../composition/index.js'
import { readGap } from '../composition/index.js'
import { AgentProblem } from '../agent/problem.js'
import { checkpoint, edition, type Checkpoint } from '../../shared/tasks.js'

export const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

export interface Work {
  /** Pinned when planning begins. Absent on already active P8 work. */
  archiveVersion?: 1
  workspace?: string
  taskId: string
  sourceFingerprint: string
  profile?: string
  profileDetails?: string
  ocrProfile?: string
  pending?: string
  researchPending?: Record<string, string>
  feedback?: string
  evidence: Evidence[]
  sections: SectionDraft[]
  current?: SectionDraft
  gaps: string[]
  attempts: number
  toolTurns?: number
  retrying?: boolean
  manual?: boolean
}

export type Job = Commission & { work: Work; draftOperation?: string }

export function initialWork(): Work {
  return { taskId: randomUUID(), sourceFingerprint: '', evidence: [], sections: [], gaps: [], attempts: 0 }
}

export function view({ work, draftOperation: _draftOperation, ...visible }: Job): Commission {
  if (visible.review && work.current) {
    const current = work.current
    const citations = new Map(work.evidence.flatMap(item => item.citations).map(cite => [cite.id, cite.label]))
    const types: Record<string, string> = {
      support: '原文依据不足', attribution: '归属待确认', quality: '表述或推理待核对', audit: '未能完成核验',
      quote: '引文与原著不符', refs: '缺少准确出处', coverage: '缺少原著依据',
    }
    const findings = work.gaps.map(gap => {
      const { target, code, excerpt, reason } = readGap(gap)
      const position = current.paragraphs.findIndex(row => row.id === target)
      const subject = position >= 0 ? '第 ' + (position + 1) + ' 段' : '本节'
      const detail = reason.replace(/\bb\d+-e\d+\b/g, id => citations.get(id) || '未找到的原文')
        .replace(/\brefs?\b/g, '出处').replace(/\bdistinction\b/g, '辨析').replace(/\bsuffix\b/g, '下文')
      return { label: subject + ' · ' + (types[code] || '内容待补充'), reason: detail, excerpt, repairNote: current.repairNotes?.[gap] }
    })
    visible.review = { ...visible.review, findings }
  }
  return visible
}

export function conflict(message = '任务已更新，请查看最新进度后重试。'): never {
  throw new AgentProblem(409, message)
}

export function includeBook(book: Material) {
  return book.status === 'ready' && !book.issues.some(issue => !issue.page && issue.decision === 'skip')
}

export class Store {
  constructor(readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS commission (
        id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS manuscript (
        job TEXT NOT NULL REFERENCES commission(id) ON DELETE CASCADE, id TEXT NOT NULL,
        hash TEXT NOT NULL, blocks TEXT, PRIMARY KEY (job,id)
      );
      CREATE TABLE IF NOT EXISTS recognized_page (
        job TEXT NOT NULL REFERENCES commission(id) ON DELETE CASCADE, cache_key TEXT NOT NULL,
        blocks TEXT NOT NULL, PRIMARY KEY (job,cache_key)
      );
      CREATE TABLE IF NOT EXISTS task_step (
        job TEXT NOT NULL REFERENCES commission(id) ON DELETE CASCADE,
        id TEXT NOT NULL, record TEXT NOT NULL, PRIMARY KEY(job,id)
      );
      CREATE TABLE IF NOT EXISTS commission_action (
        job TEXT NOT NULL REFERENCES commission(id) ON DELETE CASCADE,
        id TEXT NOT NULL, PRIMARY KEY (job,id)
      );
      CREATE TABLE IF NOT EXISTS commission_creation (
        operation TEXT PRIMARY KEY, job TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS publication (
        job TEXT PRIMARY KEY REFERENCES commission(id) ON DELETE CASCADE,
        version TEXT NOT NULL, bundle TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS shelf_setting (
        id TEXT PRIMARY KEY, title TEXT, hidden INTEGER NOT NULL DEFAULT 0
      );
    `)
  }

  transaction<T>(action: () => T) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const value = action()
      this.db.exec('COMMIT')
      return value
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  create(title: string, question: string, mode: ResearchMode = 'light', id: string = randomUUID(), materials: Material[] = [],
    selection?: ModelSelection, codex?: Commission['codex']) {
    const job: Job = {
      id, mode, format: mode === 'deep' ? 'reader' : 'report', title, revision: 0, draftRevision: 0,
      status: 'draft', stage: 'inspect', materials, question, selection: codex ? undefined : selection, codex,
      detail: materials.length ? '已复制原稿，可以拟定研究计划。' : '添加书稿后将在本机检查。',
      usage: 0, completed: materials.length, total: materials.length, work: initialWork(),
    }
    this.db.prepare('INSERT INTO commission VALUES (?, ?, ?)').run(job.id, job.revision, JSON.stringify(job))
    return job
  }

  get(id: string): Job {
    const row = this.db.prepare('SELECT state FROM commission WHERE id=?').get(id)
    if (!row) throw new AgentProblem(404, '找不到这项委托。')
    return JSON.parse(String(row.state))
  }

  created(operationId?: string) {
    if (!operationId) return
    const receipt = this.db.prepare('SELECT job FROM commission_creation WHERE operation=?').get(operationId)
    if (receipt) return this.get(String(receipt.job))
  }

  recordCreation(jobId: string, operationId?: string) {
    if (operationId) this.db.prepare('INSERT INTO commission_creation VALUES (?, ?)').run(operationId, jobId)
  }

  list(): Job[] {
    return this.db.prepare('SELECT state FROM commission ORDER BY rowid DESC').all().map(row => JSON.parse(String(row.state)))
  }

  save(job: Job, changes?: () => void) {
    const revision = job.revision
    job.draftRevision ??= revision
    this.transaction(() => {
      const result = this.db.prepare('UPDATE commission SET revision=?, state=? WHERE id=? AND revision=?')
        .run(revision + 1, JSON.stringify({ ...job, revision: revision + 1 }), job.id, revision)
      if (!result.changes) conflict()
      changes?.()
    })
    job.revision++
  }

  hasAction(jobId: string, operationId: string) {
    return Boolean(this.db.prepare('SELECT 1 FROM commission_action WHERE job=? AND id=?').get(jobId, operationId))
  }

  recordAction(jobId: string, operationId: string) {
    this.db.prepare('INSERT INTO commission_action VALUES (?, ?)').run(jobId, operationId)
  }

  hash(jobId: string, bookId: string) {
    const book = this.db.prepare('SELECT hash FROM manuscript WHERE job=? AND id=?').get(jobId, bookId)
    if (!book) throw new AgentProblem(404, '当前书组没有这份书稿。')
    return String(book.hash)
  }

  fingerprint(job: Job) {
    if (job.codex && job.materials.some(book => book.recognized.length)) {
      return digest(job.materials.map(book => [book.id, this.hash(job.id, book.id), book.status, book.issues,
        book.recognized.map(page => [page, digest(this.cached(job, this.pageKey(job, book.id, page)) ?? null)])]))
    }
    return digest(job.materials.map(book => [book.id, this.hash(job.id, book.id), book.status, book.issues]))
  }

  pageKey(job: Job, bookId: string, page: number) {
    return digest([this.hash(job.id, bookId), page, job.work.ocrProfile])
  }

  cached(job: Job, key: string): SourceBlock[] | undefined {
    const row = this.db.prepare('SELECT blocks FROM recognized_page WHERE job=? AND cache_key=?').get(job.id, key)
    return row ? JSON.parse(String(row.blocks)) : undefined
  }

  putPage(job: Job, key: string, blocks: SourceBlock[]) {
    this.db.prepare('INSERT OR REPLACE INTO recognized_page VALUES (?,?,?)').run(job.id, key, JSON.stringify(blocks))
  }

  source(job: Job, book: Material): Manuscript {
    const row = this.db.prepare('SELECT blocks FROM manuscript WHERE job=? AND id=?').get(job.id, book.id)
    const original: SourceBlock[] = row?.blocks ? JSON.parse(String(row.blocks)) : []
    const omit = new Set(book.issues.filter(item => item.page && item.decision === 'skip').map(item => item.page))
    const replaced = new Set(book.recognized)
    const blocks = original.filter(block => !block.page || (!omit.has(block.page) && !replaced.has(block.page)))
    for (const page of replaced) {
      if (omit.has(page)) continue
      const cached = this.cached(job, this.pageKey(job, book.id, page))
      if (!cached) throw new AgentProblem(409, '未找到已识别的页面，请重新检查材料。')
      blocks.push(...cached)
    }
    if (replaced.size) blocks.sort((a, b) => (a.page ?? 0) - (b.page ?? 0))
    return { id: book.id, bookId: book.id, title: book.title, blocks }
  }

  record(job: Job, step: Checkpoint['step'], output: unknown, committed?: () => void) {
    const { work } = job
    const entry = checkpoint.parse({
      groupId: job.id, taskId: work.taskId, sourceFingerprint: work.sourceFingerprint,
      operationId: work.pending || randomUUID(), checkpointId: randomUUID(), outputFingerprint: digest(output), step,
    })
    delete work.pending
    this.save(job, () => {
      this.db.prepare('INSERT INTO task_step VALUES (?,?,?)').run(job.id, entry.checkpointId, JSON.stringify(entry))
      committed?.()
    })
  }

  publish(job: Job, bundle: ReadingBundle) {
    const version = edition.parse({
      taskId: job.work.taskId, groupId: job.id, sourceFingerprint: job.work.sourceFingerprint,
      versionId: randomUUID(), outlineVersion: job.outlineVersion, contentFingerprint: digest(bundle),
      skillVersion: job.skill?.version, modelFingerprint: job.work.profile,
    })
    job.status = 'published'
    const product = job.mode === 'deep' ? '系统读本' : '研究报告'
    job.incomplete = bundle.group.incomplete
    job.gaps = bundle.group.gaps
    job.detail = job.incomplete ? product + '草稿已生成，未覆盖的材料和撤下的内容已标明。'
      : job.work.sections.some(section => section.withheld?.length)
        ? product + '已生成。已撤下无法核实的内容，并在相关章节标明。'
        : product + '已生成，可以查看正文和出处。'
    job.completed = job.total
    job.title = bundle.group.title
    this.record(job, { stage: 'publish', outlineVersion: version.outlineVersion, versionId: version.versionId }, version, () => {
      this.db.prepare('INSERT INTO publication VALUES (?,?,?)').run(job.id, JSON.stringify(version), JSON.stringify(bundle))
    })
  }

  shelf(initial: ReadingBundle[]) {
    const published = this.db.prepare('SELECT bundle FROM publication ORDER BY rowid DESC').all()
      .map(row => JSON.parse(String(row.bundle)) as ReadingBundle)
    return [...published, ...initial].filter(({ group }) => {
      const setting = this.db.prepare('SELECT * FROM shelf_setting WHERE id=?').get(group.id)
      if (setting?.title) group.title = String(setting.title)
      return !setting?.hidden
    })
  }
}
