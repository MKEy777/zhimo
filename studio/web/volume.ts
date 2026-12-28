import type { GroupSummary } from '../shared/types'

export type LightGroup = GroupSummary & { light?: boolean }

function hasPreface(group: LightGroup) {
  return !group.sample && !group.light && group.chapters[0]?.id === 'ch00'
}

export function chapterLabel(group: LightGroup, index: number) {
  if (group.format === 'report' && group.chapters[index]?.id === 'sources') return '附录'
  if (hasPreface(group) && index === 0) return '导读'
  return String(index + (hasPreface(group) ? 0 : 1)).padStart(2, '0')
}

export function chapterCount(group: LightGroup) {
  if (group.format === 'report') {
    const sections = group.chapters.filter(chapter => chapter.id !== 'sources')
    return sections.length + ' 节' + (sections.length < group.chapters.length ? ' + 出处' : '')
  }
  if (hasPreface(group)) return `导读 + ${group.chapters.length - 1} 章`
  return `${group.chapters.length} ${group.sample || group.light ? '节' : '章'}`
}
