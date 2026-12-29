import { loadSkills, stripFrontmatter } from '@earendil-works/pi-coding-agent'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { AgentProblem } from '../agent/problem.js'

export const READING_SKILL_NAMES = ['close-reading', 'reader-rewrite', 'knowledge-capture'] as const
export type ReadingSkillName = typeof READING_SKILL_NAMES[number]

export interface BundledReadingSkill {
  name: ReadingSkillName
  description: string
  body: string
  references: Record<string, string>
}

const serverRoot = dirname(import.meta.dirname)
const studioRoot = basename(serverRoot) === 'build'
  ? dirname(dirname(serverRoot))
  : basename(dirname(serverRoot)) === 'build'
    ? dirname(dirname(serverRoot))
    : dirname(serverRoot)
const skillRoot = join(studioRoot, 'skills')

let cachedSkills: Map<ReadingSkillName, BundledReadingSkill> | undefined

/**
 * Loads ONLY the three explicitly bundled P6 reading skills via Pi's loader.
 * Never discovers ambient Pi skills or user files; never exposes filesystem paths.
 */
export function loadReadingSkills(): Map<ReadingSkillName, BundledReadingSkill> {
  if (cachedSkills) return cachedSkills
  const map = new Map<ReadingSkillName, BundledReadingSkill>()
  for (const name of READING_SKILL_NAMES) {
    const filePath = join(skillRoot, name, 'SKILL.md')
    const { skills, diagnostics } = loadSkills({
      cwd: skillRoot,
      agentDir: skillRoot,
      skillPaths: [filePath],
      includeDefaults: false,
    })
    const skill = skills.find(item => item.name === name && item.filePath === filePath)
    if (!skill || diagnostics.length) {
      throw new AgentProblem(500, `无法加载精读技能 ${name}，请检查知墨安装目录。`)
    }
    const body = stripFrontmatter(readFileSync(filePath, 'utf8')).trim()
    const references: Record<string, string> = {}
    const refDir = join(skill.baseDir, 'references')
    if (existsSync(refDir)) {
      for (const file of readdirSync(refDir)) {
        if (!file.endsWith('.md')) continue
        const key = file.slice(0, -3)
        references[key] = readFileSync(join(refDir, file), 'utf8').trim()
      }
    }
    map.set(name, { name, description: skill.description, body, references })
  }
  cachedSkills = map
  return map
}

/**
 * Formats bundled reading skills for the system prompt without revealing local file paths.
 * Instructs the model to read them on demand via the sandboxed `read_skill` tool.
 */
export function formatReadingSkillsForPrompt(): string {
  const skills = loadReadingSkills()
  const lines = [
    '<available_skills>',
    '以下为内置精读技能，需要执行对应复杂流程时可调用 read_skill 按需读取全文：',
  ]
  for (const skill of skills.values()) {
    const refNames = Object.keys(skill.references)
    const refNote = refNames.length ? `（参考指南：${refNames.join('、')}）` : ''
    lines.push(`- ${skill.name}: ${skill.description}${refNote}`)
  }
  lines.push('</available_skills>')
  return lines.join('\n')
}
