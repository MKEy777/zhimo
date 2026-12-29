import type { CompositionContext } from '../../shared/commission.js'
import type { Citation } from '../../shared/types.js'
import { Converter } from 'opencc-js/t2cn'

export const quotedText = () => /“([^”]+)”|「([^」]+)」|『([^』]+)』|"([^"]+)"/gu

let simplify: ReturnType<typeof Converter> | undefined

// Compare only one-to-one character variants in a bounded passage. Never
// publish the converted string or rewrite a source document or its offsets.
function printedForm(source: string, simplified: string) {
  simplify ??= Converter({ from: 't', to: 'cn' })
  if (source.length !== simplified.length) return false
  const original = [...source]
  const query = [...simplified]
  return original.length === query.length && original.every((char, index) =>
    char === query[index] || simplify!(char) === query[index])
}

function* windows(ctx: CompositionContext, anchors: Citation[]) {
  for (const anchor of anchors) {
    const block = ctx.sources.find(source => source.id === anchor.sourceId)?.blocks[anchor.block]
    if (!block) continue
    const start = Math.max(0, anchor.offset - 180)
    yield { anchor, start, text: block.text.slice(start, anchor.offset + anchor.quote.length + 180) }
  }
}

/** A model may transcribe traditional type in simplified characters. Recover
 * only a unique source span, then apply the same literal test as publication. */
export function printedQuotation(ctx: CompositionContext, indexed: Map<string, Citation>, refs: string[], phrase: string) {
  if (inlineCitation(ctx, indexed, refs, phrase)) return phrase
  if (phrase.trim().length < 4 || phrase.length > 100 || !/\p{Script=Han}/u.test(phrase)) return
  simplify ??= Converter({ from: 't', to: 'cn' })
  const query = simplify(phrase)
  if (query.length !== phrase.length) return
  const anchors = refs.flatMap(ref => indexed.get(ref) ?? [])
  let match: { sourceId: string; block: number; offset: number; quote: string } | undefined
  for (const { anchor, start, text } of windows(ctx, anchors)) {
    const converted = simplify(text)
    if (converted.length !== text.length) continue
    for (let at = converted.indexOf(query); at >= 0; at = converted.indexOf(query, at + 1)) {
      const quote = text.slice(at, at + phrase.length)
      if (!printedForm(quote, phrase)) continue
      const offset = start + at
      if (match && (anchor.sourceId !== match.sourceId || anchor.block !== match.block || offset !== match.offset)) return
      match = { sourceId: anchor.sourceId, block: anchor.block, offset, quote }
    }
  }
  if (match && inlineCitation(ctx, indexed, refs, match.quote)) return match.quote
}

/** Editors also see the surrounding lines of a cited passage. If they quote
 * those lines, give the reader an exact link to them instead of failing the
 * whole edit or silently pointing at the neighboring sentence. */
export function inlineCitation(ctx: CompositionContext, indexed: Map<string, Citation>, refs: string[], phrase: string) {
  const anchors = refs.flatMap(ref => indexed.get(ref) ?? [])
  const direct = anchors.find(anchor => anchor.quote.includes(phrase))
  if (direct) return direct
  if (phrase.trim().length < 4 || phrase.length > 100) return
  let match: Citation | undefined
  for (const { anchor, start, text: window } of windows(ctx, anchors)) {
    const at = window.indexOf(phrase)
    if (at < 0) continue
    if (window.indexOf(phrase, at + 1) !== -1) return
    const offset = start + at
    if (match) {
      if (match.sourceId !== anchor.sourceId || match.block !== anchor.block || match.offset !== offset) return
      continue
    }
    match = { ...anchor, id: `${anchor.id}-q${offset}-${phrase.length}`, offset, quote: phrase }
  }
  return match
}
