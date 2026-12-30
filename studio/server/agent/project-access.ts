import { createHash } from 'node:crypto'
import { lstat, mkdir, realpath, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import { AgentProblem } from './problem.js'
import { installRestoredMemory } from './project-memory.js'
import type { projectStore, Workspace } from './project-store.js'
import type { AgentProvider } from './provider.js'

export function projectName(workspace: Workspace) {
  return '知墨 · ' + workspace.id.slice(0, 8)
}

export async function projectDirectory(workspace: Workspace, create: boolean, customRoot?: string) {
  const root = resolve(customRoot ?? join(process.env.LOCALAPPDATA || homedir(), 'Zhimo', 'Projects'))
  if (create) await mkdir(root, { recursive: true })
  const base = await realpath(root).catch(() => {
    throw new AgentProblem(409, '知墨项目目录不可用，请恢复原目录。')
  })
  const path = join(base, z.uuid().parse(workspace.id))
  if (create) await mkdir(path, { recursive: true })
  const actual = await realpath(path).catch(() => '')
  if (actual !== path || dirname(actual) !== base) throw new AgentProblem(409, '知墨项目目录已移动或不可用，请恢复原目录。')
  return actual
}

// Chat and background research can each be the first entry point after a restore.
export async function placeProject(store: ReturnType<typeof projectStore>, workspace: Workspace,
  root?: string, dataDir?: string) {
  let path: string
  let rebound = false
  try {
    path = await projectDirectory(workspace, workspace.mode === 'unbound', root)
  } catch (error) {
    if (!(error instanceof AgentProblem) || workspace.mode === 'unbound') throw error
    path = await projectDirectory(workspace, true, root)
    rebound = store.detachWorkspace(workspace.id)
    workspace = store.current(workspace.id, workspace.account)
  }
  if (dataDir) await installRestoredMemory(dataDir, workspace.id, path)
  return { workspace, rebound }
}

function markerPath(directory: string, threadId: string) {
  if (!threadId || threadId.length > 200 || /[\0/\\]/.test(threadId)) return undefined
  return join(directory, '.zhimo', 'threads', createHash('sha256').update(threadId).digest('hex'))
}

export async function rememberThread(directory: string, threadId: string) {
  const path = markerPath(directory, threadId)
  if (!path) throw new AgentProblem(409, '无法记录本机线程归属。')
  for (const dir of [dirname(dirname(path)), dirname(path)]) {
    await mkdir(dir, { recursive: true })
    if (!(await lstat(dir)).isDirectory()) throw new AgentProblem(409, '本机线程目录不可用。')
  }
  await writeFile(path, '', { flag: 'wx' }).catch(error => {
    if (error.code !== 'EEXIST') throw error
  })
  if (await localThread(directory, threadId) !== 'present') throw new AgentProblem(409, '本机线程记录不可用。')
}

export async function localThread(directory: string, threadId: string): Promise<'present' | 'absent' | 'untracked'> {
  const path = markerPath(directory, threadId)
  if (!path) return 'absent'
  const dir = dirname(path)
  for (const parent of [dirname(dir), dir]) {
    const stat = await lstat(parent).catch(() => undefined)
    if (!stat) return 'untracked'
    if (!stat.isDirectory()) return 'absent'
  }
  const file = await lstat(path).catch(() => undefined)
  if (!file || file.isSymbolicLink() || !file.isFile() || file.nlink !== 1) return 'absent'
  return 'present'
}

export async function openProject(workspace: Workspace, bind: NonNullable<AgentProvider['bindProject']>,
  signal: AbortSignal, root?: string) {
  const directory = await projectDirectory(workspace, workspace.mode === 'unbound', root)
  const project = await bind({
    key: workspace.id, name: projectName(workspace), accountKey: workspace.account,
    id: workspace.mode === 'unbound' ? undefined : workspace.project, directory,
  }, signal)
  if (project.directory !== directory || project.accountKey !== workspace.account ||
      (workspace.mode !== 'unbound' && project.id !== workspace.project)) {
    throw new AgentProblem(409, 'Codex 项目归属发生变化，请重新打开原项目。')
  }
  return project
}
