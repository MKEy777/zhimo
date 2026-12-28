import type { GroupSummary } from '../shared/types'

function hasPreface(group: GroupSummary) {
  return !group.sample && group.chapters[0]?.id === 'ch00'
}

export function chapterLabel(group: GroupSummary, index: number) {
  if (hasPreface(group) && index === 0) return '导读'
  return String(index + (hasPreface(group) ? 0 : 1)).padStart(2, '0')
}

export function chapterCount(group: GroupSummary) {
  if (hasPreface(group)) return `导读 + ${group.chapters.length - 1} 章`
  return `${group.chapters.length} ${group.sample ? '节' : '章'}`
}
