import type { DatabaseSync } from 'node:sqlite'
import type { AgentSelection } from '../../shared/agent-provider.js'
import { validateSelection } from '../agent/codex/index.js'
import { openProject, placeProject, projectDirectory } from '../agent/project-access.js'
import { prepareProjectFiles } from '../agent/project-files.js'
import { projectStore, type Workspace } from '../agent/project-store.js'
import type { AgentProject, AgentProvider } from '../agent/provider.js'
import { codexProfile } from './model.js'
import { conflict, type Job } from './store.js'

export interface ResearchHost {
  provider: AgentProvider
  root?: string
}
export interface CodexWork {
  provider: AgentProvider
  project: AgentProject
  workspaceId: string
  instructions: string
  selection: AgentSelection
}

function environment(provider: AgentProvider) {
  if (!provider.environmentKey || !provider.bindProject) conflict('当前 Codex 无法建立知墨项目，请检查本机版本。')
  return provider.id + '/' + provider.environmentKey
}

// Resolve the account from the native catalog, never from a browser request.
export async function prepareCodex(db: DatabaseSync, job: Job, { provider, root }: ResearchHost, first: boolean, dataDir: string) {
  const store = projectStore(db, environment(provider))
  const signal = AbortSignal.timeout(60000)
  const catalog = await provider.discover(signal)
  const selection = validateSelection(catalog, job.codex!)
  if (!catalog.accountKey) conflict('请在本机 Codex 登录后再继续。')
  store.reconcileRestore(catalog.accountKey)
  const existing = first ? store.reserve(catalog.accountKey) : store.current(job.work.workspace!, catalog.accountKey)
  let { workspace } = await placeProject(store, existing, root, dataDir)
  const project = await openProject(workspace, provider.bindProject!, signal, root)
  workspace = store.bind(workspace, project.id)
  if (!first && (codexProfile(job).hash !== job.work.profile || job.codex?.effort !== selection.effort)) {
    conflict('委托使用的 Codex 模型或推理等级已变化，请重新拟纲。')
  }
  job.codex = selection
  return workspace.id
}

// The worker restarts independently of any HTTP session. provider.open verifies
// the logged-in account, project root, tool list and effective model on each turn.
export async function codexWork(db: DatabaseSync, job: Job, { provider, root }: ResearchHost): Promise<CodexWork> {
  const env = environment(provider)
  const workspace = db.prepare('SELECT id, account, mode, project FROM agent_project WHERE id=? AND environment=?')
    .get(job.work.workspace!, env) as unknown as Workspace | undefined
  if (!workspace || workspace.mode === 'unbound' || !job.codex || codexProfile(job).hash !== job.work.profile) {
    conflict('无法关联原知墨项目，请恢复本机 Codex 环境。')
  }
  const directory = await projectDirectory(workspace, false, root)
  const files = await prepareProjectFiles(directory)
  const title = job.outline?.title || job.question || job.title
  projectStore(db, env).create(workspace.id, 'commission', job.id, title.slice(0, 100))
  return {
    provider, workspaceId: workspace.id, project: { id: workspace.project, accountKey: workspace.account, directory },
    instructions: files.instructions, selection: job.codex,
  }
}
