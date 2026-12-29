// Node 24. Read an existing P4 edition without starting Studio, opening a key or contacting a model.
// node --import tsx tools/library/p4-audit.mjs <studio.sqlite3> <commission-id> [...]
import { DatabaseSync } from 'node:sqlite'
import { digest } from '../../server/commission/store.ts'
import { validateReferences } from '../../server/library/index.ts'
import { SpanCoverage } from '../../server/research/passages.ts'
import { jobScope } from '../../server/runtime/state.ts'
import { skillInstructions } from '../../server/skills.ts'
import { coverageGaps } from '../../shared/research.ts'
import { edition } from '../../shared/tasks.ts'
import { relationships } from '../../web/graph-scope.ts'

class CheckFailure extends Error {}
const requireCheck = (ok, message) => { if (!ok) throw new CheckFailure(message) }
const total = values => values.reduce((a, b) => a + b, 0)

function audit(db, id) {
  const record = db.prepare(`SELECT c.state,p.version,p.bundle FROM publication p
    JOIN commission c ON c.id=p.job WHERE c.id=?`).get(id)
  requireCheck(record, '没有找到该委托的成品。')
  const job = JSON.parse(record.state)
  const version = edition.parse(JSON.parse(record.version))
  const bundle = JSON.parse(record.bundle)
  const { group, sources } = bundle
  const key = [id, job.work.taskId]
  requireCheck(job.status === 'published' && group.id === id && version.groupId === id &&
    version.taskId === job.work.taskId && version.outlineVersion === job.outlineVersion &&
    version.sourceFingerprint === job.work.sourceFingerprint && version.contentFingerprint === digest(bundle) &&
    version.skillVersion && version.skillVersion === job.skill?.version && version.modelFingerprint === job.work.profile,
  '成品、计划、材料、模型或方法版本不一致。')
  const guide = skillInstructions(db, id, job.skill)
  validateReferences(bundle)
  const scope = jobScope(job, false)
  const coverage = JSON.parse(db.prepare('SELECT coverage FROM research_coverage WHERE job=? AND work=? AND scope=?')
    .get(...key, scope).coverage)
  const tasks = db.prepare('SELECT task FROM research_unit WHERE job=? AND work=?').all(...key).map(row => JSON.parse(row.task))
  const roles = new Set(tasks.map(task => task.role))
  for (const role of roles) guide(role)
  const active = db.prepare('SELECT count(*) AS n FROM research_request WHERE job=? AND work=?').get(...key)
  requireCheck(!active.n && !tasks.some(t => ['queued', 'running', 'paused'].includes(t.status)), '成品仍有在途任务。')
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='research_reply'").get()) {
    requireCheck(!db.prepare('SELECT 1 FROM research_reply WHERE job=? AND work=?').get(...key), '成品仍有临时回复。')
  }
  const repairs = db.prepare('SELECT requests FROM research_repair WHERE job=? AND work=?').all(...key).map(row => row.requests)
  const repairLimit = Math.max(0, ...repairs)
  requireCheck(repairLimit <= 2, '有小节超过修订上限。')
  const counts = db.prepare('SELECT kind,count(*) AS n FROM research_activity WHERE job=? AND work=? GROUP BY kind').all(...key)
  const events = Object.fromEntries(counts.map(row => [row.kind, row.n]))
  requireCheck((events.repair ?? 0) === total(repairs), '持久化扣次与活动记录不一致。')
  const deep = job.mode === 'deep'
  requireCheck(JSON.stringify(group.topics) === JSON.stringify(coverage.topics) &&
    (!group.topics || (deep && group.topics.length === job.outline.sections.length &&
    group.topics.every((topic, i) => topic.question === job.outline.sections[i].question))), '成品要点与确认计划或覆盖记录不一致。')
  requireCheck(group.format === (deep ? 'reader' : 'report') && coverage.books.length === group.books.length &&
    coverage.books.length === job.outline.books.length, '交付形式或书目数量与确认计划不符。')
  const chapters = group.chapters.filter(ch => ch.id !== 'sources')
  const paragraphs = chapters.flatMap(ch => ch.blocks).filter(row => !['h2', 'h3'].includes(row.kind))
  const marked = new Set(paragraphs.flatMap(row => row.terms.flatMap(term => term.ids)))
  const refs = [...new Set(paragraphs.flatMap(row => row.citations))]
  requireCheck(refs.length > 0, '正文没有可核验的原著出处。')
  if (!deep) {
    const appendix = group.chapters.at(-1)
    requireCheck(chapters.length >= 3 && chapters.length <= 5 && appendix.id === 'sources' &&
      JSON.stringify(appendix.blocks.flatMap(row => row.citations)) === JSON.stringify(refs), '报告章节数或出处顺序异常。')
  }
  const links = relationships(group.concepts)
  const terms = new Map(group.concepts.map(term => [term.id, term]))
  const cross = links.filter(link => terms.get(link.source).bookId !== terms.get(link.target).bookId)
  const allRefs = Object.values(group.citations)
  const gapCount = coverageGaps(coverage).all.length
  const notices = paragraphs.filter(row => row.text.startsWith('此处待核实')).length
  requireCheck(Boolean(group.incomplete) === Boolean(job.incomplete) && !!coverage.incomplete === !!group.incomplete &&
    (group.incomplete || !(notices || gapCount)), '缺口没有在成品和任务上同步标明。')
  const books = coverage.books.map((item, index) => {
    const files = new Map(sources.filter(source => source.bookId === item.bookId).map(source => [source.id, source]))
    const length = total([...files.values()].flatMap(source => source.blocks.map(row => row.text.length)))
    requireCheck(files.size && length === item.total + item.excluded && item.read <= item.total &&
      item.reread <= item.read && item.covered <= item.claims, '按书汇总的覆盖数字与原稿不一致。')
    if (deep) {
      const read = new SpanCoverage()
      const again = new SpanCoverage()
      const rows = db.prepare(`SELECT task,output FROM research_unit WHERE job=? AND work=? AND scope=?
        AND json_extract(task,'$.bookId')=? AND json_extract(task,'$.status')='completed'
        AND json_extract(task,'$.role') IN ('researcher','rereader')`).iterate(...key, scope, item.bookId)
      for (const row of rows) {
        const spans = JSON.parse(row.output).exposed
        for (const span of spans) {
          const block = files.get(span.sourceId)?.blocks[span.block]
          requireCheck(block && [span.block, span.from, span.to].every(Number.isSafeInteger) &&
            span.from >= 0 && span.to > span.from && span.to <= block.text.length, '通读记录越过原文边界。')
        }
        read.add(spans)
        if (JSON.parse(row.task).role === 'rereader') again.add(spans)
      }
      requireCheck(read.length === item.read && again.length === item.reread, '通读或复读区间的并集与记录不一致。')
      requireCheck(group.incomplete || (item.read === item.total && item.covered === item.claims && item.claims),
        '完整读本缺少通读区间或核心论点。')
    }
    return { number: index + 1, sources: files.size, scope: item.scope, total: item.total, read: item.read,
      reread: item.reread, excluded: item.excluded, claims: item.claims, covered: item.covered,
      bodyCitations: refs.filter(ref => group.citations[ref].bookId === item.bookId).length }
  })
  return { mode: job.mode, incomplete: !!group.incomplete, gapCount, notices, books,
    chapters: chapters.length, paragraphs: paragraphs.length, textUtf16: total(paragraphs.map(p => p.text.length)),
    exactCitations: allRefs.length, distinctBodyCitations: refs.length, terms: terms.size, termsMarked: marked.size,
    links: links.length, crossBookLinks: cross.length, tokens: job.usage, toolCalls: events.tool ?? 0,
    repairRequests: total(repairs), maxRepairsInSection: repairLimit, roles: roles.size,
    completed: tasks.filter(t => t.status === 'completed').length, skipped: tasks.filter(t => t.status === 'skipped').length }
}

const [file, ...ids] = process.argv.slice(2)
let db
try {
  requireCheck(file && ids.length, '请指定数据库文件和至少一个委托 ID。')
  db = new DatabaseSync(file, { readOnly: true })
  db.exec('BEGIN')
  console.log(JSON.stringify(ids.map(id => audit(db, id)), null, 2))
} catch (error) {
  console.error(error instanceof CheckFailure ? error.message : '读取成品或核对引用失败，请检查数据库和版本。')
  process.exitCode = 1
} finally { db?.close() }
