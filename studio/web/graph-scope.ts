import type { Chapter, Concept } from '../shared/types'

export type GraphRelationship = {
  id: string; source: string; target: string; label: string; directed: boolean; explanation?: string; citations: string[]
}

export function relationships(concepts: Concept[]) {
  const ids = new Set(concepts.map(concept => concept.id))
  const edges = new Map<string, GraphRelationship>()
  for (const concept of concepts) {
    for (const link of concept.links) {
      if (!ids.has(link.to) || link.to === concept.id) continue
      const directed = link.directed !== false
      const endpoints = [concept.id, link.to]
      if (!directed) endpoints.sort()
      const [source, target] = endpoints
      const id = JSON.stringify([source, target, link.type, directed])
      const previous = edges.get(id)
      edges.set(id, {
        id, source, target, label: link.type, directed, explanation: previous?.explanation || link.explanation,
        citations: [...new Set([...(previous?.citations ?? []), ...(link.citations ?? [])])],
      })
    }
  }
  return [...edges.values()]
}

export function localConcepts(center: string, depth: number, links: GraphRelationship[]) {
  let included = new Set([center])
  for (let level = 0; level < depth; level++) {
    const expanded = new Set(included)
    for (const link of links) {
      if (included.has(link.source)) expanded.add(link.target)
      if (included.has(link.target)) expanded.add(link.source)
    }
    included = expanded
  }
  return included
}

export function topicConcepts(chapter: Chapter) {
  return new Set(chapter.blocks.flatMap(block => block.terms.flatMap(term => term.ids)))
}
