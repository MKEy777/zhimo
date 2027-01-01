import { join } from 'node:path'
import { z } from 'zod'
import type { ComputerMode } from '../../../shared/agent-provider.js'

export function permissionPolicy(mode: ComputerMode = 'readonly') {
  const full = mode === 'full'
  const readonly = mode === 'readonly'
  return {
    sandbox: full ? 'danger-full-access' : readonly ? 'read-only' : 'workspace-write',
    sandboxType: full ? 'dangerFullAccess' : readonly ? 'readOnly' : 'workspaceWrite',
    approvalPolicy: full || readonly ? 'never' : 'on-request',
    approvalsReviewer: mode === 'review' ? 'auto_review' : 'user',
    disabled: readonly ? disabledFeatures : disabledFeatures.filter(name => name !== 'shell_tool' && name !== 'unified_exec'),
  }
}

export const disabledFeatures = [
  'apps', 'plugins', 'hooks', 'shell_tool', 'unified_exec', 'view_image', 'image_generation',
  'browser_use', 'in_app_browser', 'computer_use', 'multi_agent', 'multi_agent_v2',
  'memories', 'goals', 'code_mode', 'skill_mcp_dependency_install',
]

export function codexEnvironment() {
  const keys = ['SystemRoot', 'SystemDrive', 'WINDIR', 'COMSPEC', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
    'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'ProgramData', 'CODEX_HOME']
  const env = Object.fromEntries(keys.filter(key => process.env[key]).map(key => [key, process.env[key]!]))
  if (env.SystemRoot) env.Path = [join(env.SystemRoot, 'System32'), env.SystemRoot].join(';')
  return env
}

export function launchArgs(root: string, ephemeral: boolean, model?: string, mode: ComputerMode = 'readonly') {
  const policy = permissionPolicy(mode)
  const config = {
    ...(model && { model }),
    model_provider: 'openai',
    chatgpt_base_url: 'https://chatgpt.com/backend-api/',
    approval_policy: policy.approvalPolicy,
    sandbox_mode: policy.sandbox,
    approvals_reviewer: policy.approvalsReviewer,
    ...(mode !== 'readonly' && { 'features.shell_tool': true, 'features.unified_exec': true,
      'sandbox_workspace_write.network_access': false, 'sandbox_workspace_write.writable_roots': [] }),
    project_doc_max_bytes: 0,
    allow_login_shell: false,
    web_search: 'disabled',
    notify: [],
    'history.persistence': 'none',
    'analytics.enabled': false,
    'skills.bundled.enabled': false,
    'skills.include_instructions': false,
    // 0.180 may dispatch even read-only MCP through this host.
    'features.code_mode_host': true,
    ...(ephemeral && { sqlite_home: join(root, 'state') }),
  }
  return [
    'app-server', '--listen', 'stdio://', '--forced-login-method', 'chatgpt',
    '--log-dir', join(root, 'logs'),
    ...Object.entries(config).flatMap(([key, value]) => ['-c', key + '=' + JSON.stringify(value)]),
    ...policy.disabled.flatMap(feature => ['--disable', feature]),
  ]
}

const layer = z.object({ mcp_servers: z.record(z.string().regex(/^[A-Za-z0-9_-]+$/), z.unknown()).optional() })
const configuration = z.object({
  config: layer,
  layers: z.array(z.object({ config: layer })),
  origins: z.record(z.string(), z.object({ name: z.object({ type: z.string() }) })).optional(),
})

export function mcpNames(result: unknown) {
  const parsed = configuration.safeParse(result).data
  if (!parsed) throw new Error('无法识别 Codex 配置层。')
  const names = new Set<string>()
  for (const config of [parsed.config, ...parsed.layers.map(layer => layer.config)]) {
    for (const name of Object.keys(config.mcp_servers ?? {})) {
      const origin = parsed.origins?.['mcp_servers.' + name + '.enabled']?.name.type
      if (origin === 'legacyManagedConfigTomlFromFile' || origin === 'legacyManagedConfigTomlFromMdm') {
        throw new Error('系统管理的 MCP 配置优先于线程设置。')
      }
      names.add(name)
    }
  }
  return [...names]
}

export function threadConfig(existing: string[], mode: ComputerMode = 'readonly') {
  const config: Record<string, unknown> = { web_search: 'disabled', allow_login_shell: false }
  for (const feature of permissionPolicy(mode).disabled) config['features.' + feature] = false
  for (const name of existing) config['mcp_servers.' + name + '.enabled'] = false
  return config
}
