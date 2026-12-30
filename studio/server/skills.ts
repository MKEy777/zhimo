import { loadSkills, stripFrontmatter } from '@earendil-works/pi-coding-agent'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { ResearchMode, ResearchRole, SkillInfo } from '../shared/research.js'
import { AgentProblem } from './agent/problem.js'

const serverRoot = dirname(import.meta.dirname)
const skillRoot = join(basename(serverRoot) === 'build' ? dirname(serverRoot) : serverRoot, 'skills')
const registry = {
  light: {
    name: 'light-research',
    guides: { supervisor: 'plan', researcher: 'evidence', writer: 'report', reviewer: 'check', repairer: 'check' },
  },
  deep: {
    name: 'deep-distillation',
    guides: {
      supervisor: 'plan', researcher: 'read', rereader: 'read', synthesizer: 'synthesis',
      lexicographer: 'concepts', comparator: 'concepts', planner: 'book', writer: 'book',
      reviewer: 'check', repairer: 'check', editor: 'check',
    },
  },
} as const

export interface SkillSnapshot {
  info: SkillInfo
  body: string
  guides: Record<string, string>
  roles: Partial<Record<ResearchRole, string>>
}

function fingerprint({ info, body, guides, roles }: SkillSnapshot) {
  return createHash('sha256').update(JSON.stringify([info.mode, info.name, info.description, body, guides, roles])).digest('hex')
}

/** Only explicitly bundled skills may be invoked. User manuscripts and Pi's ambient skills are never instruction sources. */
export function loadResearchSkill(mode: ResearchMode): SkillSnapshot {
  const { name, guides: roles } = registry[mode]
  const path = join(skillRoot, name, 'SKILL.md')
  const { skills, diagnostics } = loadSkills({
    cwd: skillRoot, agentDir: skillRoot, skillPaths: [path], includeDefaults: false,
  })
  const skill = skills.find(item => item.name === name && item.filePath === path)
  if (!skill || diagnostics.length) throw new AgentProblem(500, '无法加载研究方法，请检查知墨安装目录中的 ' + name + '。')
  const body = stripFrontmatter(readFileSync(path, 'utf8')).trim()
  const guides: Record<string, string> = {}
  for (const guide of new Set(Object.values(roles))) {
    const text = readFileSync(join(skill.baseDir, 'references', guide + '.md'), 'utf8').trim()
    if (!text || !body.includes('references/' + guide + '.md')) throw new AgentProblem(500, '研究方法的角色指南不完整。')
    guides[guide] = text
  }
  const snapshot: SkillSnapshot = {
    info: { name, mode, description: skill.description, version: '' }, body, roles, guides,
  }
  snapshot.info.version = fingerprint(snapshot)
  return snapshot
}

export function initSkills(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS commission_skill (
    job TEXT NOT NULL REFERENCES commission(id) ON DELETE CASCADE,
    version TEXT NOT NULL, snapshot TEXT NOT NULL, PRIMARY KEY (job, version)
  )`)
}

export function pinSkill(db: DatabaseSync, jobId: string, snapshot: SkillSnapshot) {
  // Starting again from materials also restores a damaged copy of this
  // exact version. Other versions remain pinned to their own content.
  db.prepare(`INSERT INTO commission_skill(job,version,snapshot) VALUES(?,?,?)
    ON CONFLICT(job,version) DO UPDATE SET snapshot=excluded.snapshot`)
    .run(jobId, snapshot.info.version, JSON.stringify(snapshot))
}

export function pinnedSkill(db: DatabaseSync, jobId: string, info: SkillInfo) {
  const row = db.prepare('SELECT snapshot FROM commission_skill WHERE job=? AND version=?').get(jobId, info.version)
  let snapshot: SkillSnapshot
  try {
    snapshot = JSON.parse(String(row?.snapshot))
    if (!snapshot || snapshot.info.version !== info.version || fingerprint(snapshot) !== info.version ||
        snapshot.info.mode !== info.mode || snapshot.info.name !== registry[info.mode].name ||
        snapshot.info.name !== info.name) throw new Error('invalid snapshot')
  } catch {
    throw new AgentProblem(409, '本次委托的研究方法快照缺失或已损坏。请返回材料重新拟定计划。')
  }
  return snapshot
}

export function skillInstructions(db: DatabaseSync, jobId: string, info: SkillInfo) {
  const snapshot = pinnedSkill(db, jobId, info)
  return (role: ResearchRole) => {
    const guide = snapshot.roles[role]
    if (!guide || !snapshot.guides[guide]) throw new AgentProblem(409, '这项研究方法未分配当前角色。')
    return [`<skill name="${info.name}" role="${role}">`, snapshot.body, snapshot.guides[guide], '</skill>'].join('\n')
  }
}
