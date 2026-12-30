import type { ResearchArchive, ResearchKind } from '../../shared/archive.js'
import { researchSections } from '../../shared/archive.js'

export interface ResearchSearchField {
  field: 'title' | 'section' | 'body'
  text: string
  label: string
}

export interface ResearchSearchDocument {
  id: string
  kind: ResearchKind
  title: string
  bookIds: string[]
  related: string[]
  fields: ResearchSearchField[]
}

export function researchEnabled(
  hasResearch: boolean | undefined,
  archive: ResearchArchive | undefined,
): archive is ResearchArchive {
  return hasResearch === true && archive?.version === 1
}

function alreadyInSections(entry: ResearchArchive['entries'][number], text: string): boolean {
  const needle = text.replace(/\r\n/g, '\n').trim()
  if (!needle) return true
  return entry.sections.some(section => section.lines.some(line =>
    line.text.replace(/\r\n/g, '\n').trim() === needle))
}

/** Compact, searchable projection. Legacy groups without a published archive yield nothing. */
export function projectResearch(archive: ResearchArchive): ResearchSearchDocument[] {
  const findingsByTopic = new Map<string, ResearchArchive['findings']>()
  for (const finding of archive.findings) {
    const list = findingsByTopic.get(finding.topicId) ?? []
    list.push(finding)
    findingsByTopic.set(finding.topicId, list)
  }
  return archive.entries.map(entry => {
    const fields: ResearchSearchField[] = []
    if (entry.title.trim()) fields.push({ field: 'title', text: entry.title, label: '标题' })
    const findings = findingsByTopic.get(entry.id) ?? []
    for (const section of researchSections(entry, findings)) {
      if (section.title.trim()) fields.push({ field: 'section', text: section.title, label: '小节' })
      for (const line of section.lines) {
        if (line.text.trim()) fields.push({ field: 'body', text: line.text, label: section.title || '正文' })
      }
    }
    if ('steps' in entry) {
      for (const step of entry.steps) {
        if (step.text.trim() && !alreadyInSections(entry, step.text)) {
          fields.push({ field: 'body', text: step.text, label: '论证' })
        }
      }
      for (const frame of entry.frameworks) {
        if (!frame.text.trim() || alreadyInSections(entry, frame.text)) continue
        if (frame.name.trim()) fields.push({ field: 'section', text: frame.name, label: '框架' })
        fields.push({ field: 'body', text: frame.text, label: frame.name || '框架' })
      }
    }
    for (const finding of findings) {
      const text = `${finding.type} · ${finding.explanation}`.trim()
      if (text) fields.push({ field: 'body', text, label: finding.adopted ? '已采纳判断' : '未采纳判断' })
    }
    return {
      id: entry.id,
      kind: entry.kind,
      title: entry.title,
      bookIds: entry.bookIds,
      related: entry.related,
      fields,
    }
  })
}
