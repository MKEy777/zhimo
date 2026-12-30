import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Commission, Material } from '../../shared/commission.js'
import type { ResearchMode } from '../../shared/research.js'
import type { ModelSelection, ReadingBundle } from '../../shared/types.js'
import { AgentProblem } from '../agent/problem.js'
import { bookPath } from './materials.js'
import { digest, type Store } from './store.js'

/** Fork the original files and inspected text, never the previous writer's chapters or chat. */
export async function reuseOriginals(store: Store, directory: string, bundle: ReadingBundle,
  title: string, question: string, mode: ResearchMode, operationId?: string, selection?: ModelSelection, codex?: Commission['codex']) {
  const { group, sources } = bundle
  if (!sources.length) throw new AgentProblem(422, '书组没有可用原稿。')
  const prior = store.db.prepare('SELECT 1 FROM publication WHERE job=?').get(group.id) ? store.get(group.id) : undefined
  const id = randomUUID()
  const folder = join(directory, 'materials', id)
  await mkdir(join(directory, 'materials'), { recursive: true })
  await mkdir(folder)
  try {
    const originals: { material: Material; hash: string; blocks: string }[] = []
    for (const source of sources) {
      const book = group.books.find(item => item.id === source.bookId)
      const original = prior?.materials.find(item => item.id === source.id)
      const auxiliary = prior?.outline?.books.some(entry => entry.auxiliaryIds?.includes(source.id))
      const materialId = randomUUID()
      const path = join(folder, materialId)
      // The published view excludes skipped pages. Preserve both the local
      // text and the skip decision, so changing it can still restore the text.
      // Previously transcribed pages are already text in this copy.
      const issues = original?.issues.filter(issue => issue.page && issue.decision !== 'ocr') ?? []
      const content = original && prior && issues.some(issue => issue.decision === 'skip')
        ? store.source(prior, { ...original, issues: [] }).blocks : source.blocks
      const blocks = JSON.stringify(content)
      if (original && prior) await copyFile(bookPath(directory, prior, original.id), path)
      else await writeFile(path, source.blocks.map(block => block.text).join('\n\n'), 'utf8')
      const material: Material = {
        id: materialId, title: source.title, author: original?.author || (auxiliary ? '' : book?.author ?? ''),
        name: original?.name ?? source.title + '.txt', format: original?.format ?? 'txt',
        status: 'ready', issues, recognized: [], pages: original?.pages,
        characters: source.blocks.reduce((sum, block) => sum + block.text.length, 0),
      }
      originals.push({ material, blocks, hash: original ? store.hash(group.id, original.id) : digest(source.blocks) })
    }
    const outcome = store.transaction(() => {
      const previous = store.created(operationId)
      if (previous) return previous
      const job = store.create(title, question, mode, id, originals.map(item => item.material), selection, codex)
      const insert = store.db.prepare('INSERT INTO manuscript(job,id,hash,blocks) VALUES(?,?,?,?)')
      for (const item of originals) insert.run(id, item.material.id, item.hash, item.blocks)
      store.recordCreation(job.id, operationId)
      return job
    })
    if (outcome.id !== id) await rm(folder, { recursive: true, force: true })
    return outcome
  } catch (error) {
    await rm(folder, { recursive: true, force: true })
    if (error instanceof AgentProblem) throw error
    throw new AgentProblem(409, '未能复制书稿，请检查原书组的本机文件。')
  }
}
