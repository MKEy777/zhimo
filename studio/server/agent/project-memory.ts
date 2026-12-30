import { createHash, randomUUID } from 'node:crypto'
import { lstat, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import type { ProjectMemory } from '../../shared/agent-provider.js'
import { AgentProblem } from './problem.js'

function memory(text: string): ProjectMemory {
  return { text, revision: createHash('sha256').update(text).digest('hex') }
}

export async function readMemoryFile(path: string) {
  if (!(await lstat(dirname(path))).isDirectory()) throw new AgentProblem(409, '项目偏好目录不可用。')
  const stat = await lstat(path)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8192) {
    throw new AgentProblem(409, '项目偏好文件已移动、链接或超出长度限制。')
  }
  const bytes = await readFile(path)
  const text = bytes.toString('utf8')
  if (!Buffer.from(text).equals(bytes)) throw new AgentProblem(409, '项目偏好文件编码无效。')
  if (text.length > 2000) throw new AgentProblem(409, '请将项目偏好精简到 2000 字以内。')
  return memory(text)
}

export function readMemory(directory: string) {
  return readMemoryFile(join(directory, 'MEMORY.md'))
}

export function restoredMemoryPath(dataDir: string, workspaceId: string) {
  return join(dataDir, 'codex-memory', z.uuid().parse(workspaceId) + '.md')
}

export async function optionalMemory(path: string) {
  try { return await readMemoryFile(path) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

const saving = new Set<string>()
const installing = new Map<string, Promise<void>>()
export async function installRestoredMemory(dataDir: string, workspaceId: string, directory: string) {
  const source = restoredMemoryPath(dataDir, workspaceId)
  const current = installing.get(source)
  if (current) return current
  const install = installMemoryFile(source, directory)
  installing.set(source, install)
  try { await install } finally { installing.delete(source) }
}

async function installMemoryFile(source: string, directory: string) {
  const saved = await optionalMemory(source)
  if (!saved) return
  if (saving.has(directory)) throw new AgentProblem(409, '项目偏好正在保存，请稍后重试。')
  saving.add(directory)
  const temp = join(directory, '.preferences-' + randomUUID())
  try {
    await writeFile(temp, saved.text, { flag: 'wx' })
    await rename(temp, join(directory, 'MEMORY.md'))
    await unlink(source)
  } finally {
    saving.delete(directory)
    await unlink(temp).catch(() => {})
  }
}

export async function saveMemory(directory: string, input: ProjectMemory) {
  if (saving.has(directory)) throw new AgentProblem(409, '项目偏好正在保存，请稍后重试。')
  saving.add(directory)
  const temp = join(directory, '.preferences-' + randomUUID())
  try {
    await writeFile(temp, input.text, { flag: 'wx' })
    try {
      if ((await readMemory(directory)).revision !== input.revision) {
        throw new AgentProblem(409, '项目偏好已在另一处修改，请重新读取。')
      }
      await rename(temp, join(directory, 'MEMORY.md'))
    } catch (error) {
      await unlink(temp).catch(() => {})
      throw error
    }
    return memory(input.text)
  } finally { saving.delete(directory) }
}
