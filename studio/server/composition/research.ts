// TypeScript adaptation of LangChain Open Deep Research's supervisor_tools.
// See docs/licenses/open-deep-research.txt for the upstream revision and license.
import type { CompositionContext, Outline } from '../../shared/commission.js'
import { extract } from './generate.js'
import { InvalidReply, type Evidence } from './schema.js'

const maxConcurrentResearchers = 2

/** The approved book roles are the supervisor's assignments. Give each researcher
 * an isolated Pi turn, and commit successes even when another researcher fails. */
export async function researchBatch(
  ctx: CompositionContext, outline: Outline, completed: Evidence[],
  onEvidence: (evidence: Evidence) => void,
  delegate?: (bookId: string) => Promise<Evidence>,
) {
  const done = new Set(completed.map(item => item.bookId))
  const assignments = ctx.books.filter(book => !done.has(book.id)).slice(0, maxConcurrentResearchers)
  const results = await Promise.allSettled(assignments.map(async book => {
    if (delegate) return onEvidence(await delegate(book.id))
    const researcher: CompositionContext = {
      ...ctx,
      sources: ctx.sources.filter(source => source.bookId === book.id),
      complete: (system, prompt, _bookId, tools) => ctx.complete(system, prompt, book.id, tools),
    }
    const evidence = await extract(researcher, outline, book.id)
    if (!evidence.citations.length) {
      throw new Error('《' + book.title + '》没有可逐字定位的证据。请重试本书，或返回材料检查正文。')
    }
    onEvidence(evidence)
  }))
  // Never replay an ambiguous network failure alongside a known malformed reply.
  const failures = results.filter(result => result.status === 'rejected')
  const failure = failures.find(result => !(result.reason instanceof InvalidReply)) ?? failures[0]
  if (failure) throw failure.reason
}
