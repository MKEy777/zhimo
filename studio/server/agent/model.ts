import { request as requestHttp, type ClientRequestArgs } from 'node:http'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { LookupFunction, TcpNetConnectOpts } from 'node:net'
import type { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'
import { z } from 'zod'
import { normalizeContext, type Model, type SimpleStreamOptions, type UserMessage } from '@earendil-works/pi-ai'
import { streamSimple } from '@earendil-works/pi-ai/api/openai-completions'
import { defaultModelContextWindow, thinkingLevels, type ModelCapabilities, type ModelCatalog, type ModelInfo, type ModelProfile,
  type ModelSelection, type OcrInfo, type ThinkingLevel } from '../../shared/types.js'
import { protectCredential, unprotectCredential } from './credential.js'
import { AgentProblem } from './problem.js'

const modelName = z.string().trim().min(1).max(200).regex(/^[^\u0000-\u001f\u007f]+$/u)
const modelConfig = z.object({
  baseUrl: z.string().trim().min(1).max(550),
  model: modelName,
  key: z.string().trim().max(2048).regex(/^[!-~]*$/).optional(),
  removeKey: z.boolean().optional(),
})
const ocrConfig = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('off') }).strict(),
  z.object({ mode: z.literal('shared'), model: z.union([z.literal(''), modelName]), profileId: z.string().min(1).max(80).optional() }).strict(),
  modelConfig.extend({ mode: z.literal('custom') }).strict(),
])
const levels = z.enum(thinkingLevels)
export const modelSelection = z.object({ profileId: z.string().min(1).max(80), thinking: levels }).strict()
const capabilities = {
  contextWindow: z.number().int().min(4096).max(4_000_000),
  maxTokens: z.number().int().min(256).max(200_000),
  levels: z.partialRecord(levels, z.string().trim().regex(/^[\w.-]{1,32}$/)),
  defaultThinking: levels,
  supportsImages: z.boolean(),
}
function validCapabilities(item: Omit<ModelCapabilities, 'name'>) {
  return item.maxTokens <= item.contextWindow - 2048 &&
    (item.defaultThinking === 'off' || Boolean(item.levels[item.defaultThinking]))
}
const extraModel = z.object({ ...capabilities, model: modelName, id: z.uuid().optional() }).strict().refine(validCapabilities)
const profileConfig = modelConfig.extend({
  ...capabilities,
  name: z.string().trim().min(1).max(100),
  id: z.string().min(1).max(80).optional(),
  makeDefault: z.boolean(),
  extraModels: z.array(extraModel).max(99).optional(),
  defaultIndex: z.number().int().nonnegative().optional(),
}).strict().refine(validCapabilities)
type ServiceOptions = ModelCapabilities & {
  extraModels?: Array<z.infer<typeof extraModel> & { id: string }>
  defaultIndex?: number
}
const primaryId = 'primary'
const defaults: ModelCapabilities = {
  name: '', contextWindow: defaultModelContextWindow, maxTokens: 2048, levels: {}, defaultThinking: 'off', supportsImages: false,
}
const completionsPath = '/chat/completions'

function loopback(url: URL) {
  return url.hostname === 'localhost' || url.hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(url.hostname)
}

const localLookup: LookupFunction = (_hostname, options, done) => {
  if (options.all) done(null, [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }])
  else done(null, '127.0.0.1', 4)
}

function postLoopback(endpoint: URL, body: string, headers: Headers, signal: AbortSignal): Promise<Response> {
  // A loopback HTTP request must be direct even if Node's global fetch uses an environment proxy.
  headers.set('accept-encoding', 'identity')
  return new Promise((resolve, reject) => {
    const options: ClientRequestArgs & Pick<TcpNetConnectOpts, 'autoSelectFamily'> = {
      method: 'POST', headers: Object.fromEntries(headers), agent: false, signal,
      lookup: endpoint.hostname === 'localhost' ? localLookup : undefined, autoSelectFamily: true,
    }
    const request = requestHttp(endpoint, options, incoming => {
      const code = incoming.statusCode ?? 502
      const type = incoming.headers['content-type']
      if (code < 200 || code > 599 || code === 204 || code === 205 || code === 304) {
        incoming.destroy()
        resolve(new Response(null, { status: code < 200 || code > 599 ? 502 : code }))
        return
      }
      const stream = Readable.toWeb(incoming) as ReadableStream<Uint8Array>
      resolve(new Response(stream, { status: code, headers: type ? { 'Content-Type': type } : undefined }))
    })
    request.once('error', reject)
    request.end(body)
  })
}

function endpointOf(baseUrl: string) {
  const invalid = () => new AgentProblem(422, '请填写有效的接口地址，去除内嵌凭据、查询参数和片段。')
  if (/[\s\u0000-\u001f\u007f\\?#]/u.test(baseUrl) || !/^https?:\/\/[^/@]+/i.test(baseUrl)) throw invalid()
  let endpoint: URL
  try {
    endpoint = new URL(baseUrl)
  } catch {
    throw invalid()
  }
  const authority = baseUrl.slice(baseUrl.indexOf('://') + 3).split('/', 1)[0]
  if (authority.includes('@') || endpoint.port === '0' || !endpoint.hostname) throw invalid()
  if (endpoint.protocol === 'http:' && !loopback(endpoint)) {
    throw new AgentProblem(422, '远程模型接口必须使用 HTTPS。本机 HTTP 请使用 localhost、127.0.0.1 或 [::1]。')
  }
  endpoint.pathname = endpoint.pathname.replace(/\/+$/, '') || '/v1'
  if (!endpoint.pathname.endsWith(completionsPath)) endpoint.pathname += completionsPath
  return endpoint
}

function parseConfig(body: unknown) {
  const parsed = modelConfig.safeParse(body)
  if (!parsed.success) throw new AgentProblem(422, '请检查接口地址、模型名称和 API 密钥的格式。')
  const { model, key, removeKey } = parsed.data
  const baseUrl = parsed.data.baseUrl.replace(/\/+$/, '')
  if (key && removeKey) throw new AgentProblem(422, '请分别保存新密钥或移除已保存密钥。')
  return { baseUrl, model, key, removeKey, endpoint: endpointOf(baseUrl) }
}

function parseOcr(body: unknown) {
  const value = ocrConfig.safeParse(body).data
  if (!value) throw new AgentProblem(422, '请检查 OCR 模式和模型配置。')
  return value
}

export function modelSettings(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_model (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      base_url TEXT NOT NULL, model TEXT NOT NULL, endpoint TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_credential (
      endpoint TEXT PRIMARY KEY, ciphertext BLOB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ocr_config (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      mode TEXT NOT NULL DEFAULT 'off' CHECK (mode IN ('off', 'shared', 'custom')),
      shared_model TEXT NOT NULL DEFAULT '', base_url TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '', endpoint TEXT NOT NULL DEFAULT ''
    );
    INSERT OR IGNORE INTO ocr_config (singleton) VALUES (1);
    CREATE TABLE IF NOT EXISTS agent_model_profile (
      id TEXT PRIMARY KEY, base_url TEXT NOT NULL, model TEXT NOT NULL, endpoint TEXT NOT NULL, options TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_default_profile (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), profile_id TEXT NOT NULL
    );
  `)
  if (!db.prepare('PRAGMA table_info(ocr_config)').all().some(column => column.name === 'profile_id')) {
    db.exec('ALTER TABLE ocr_config ADD COLUMN profile_id TEXT')
  }
  const read = db.prepare(`
    SELECT model, base_url AS baseUrl, endpoint, agent_credential.ciphertext AS ciphertext
    FROM agent_model LEFT JOIN agent_credential USING (endpoint) WHERE singleton = 1
  `)
  const credential = db.prepare('SELECT ciphertext FROM agent_credential WHERE endpoint = ?')
  const save = db.prepare('INSERT OR REPLACE INTO agent_model VALUES (1, ?, ?, ?)')
  const saveKey = db.prepare('INSERT OR REPLACE INTO agent_credential VALUES (?, ?)')
  const removeKey = db.prepare('DELETE FROM agent_credential WHERE endpoint = ?')
  const readOcr = db.prepare('SELECT * FROM ocr_config WHERE singleton = 1')
  const saveOcrMode = db.prepare(`UPDATE ocr_config SET mode = ?, shared_model = COALESCE(?, shared_model),
    profile_id = CASE WHEN ? = 'shared' THEN ? ELSE profile_id END WHERE singleton = 1`)
  const saveCustom = db.prepare("UPDATE ocr_config SET mode = 'custom', base_url = ?, model = ?, endpoint = ? WHERE singleton = 1")
  const extraProfiles = db.prepare('SELECT * FROM agent_model_profile ORDER BY rowid')
  const getDefault = db.prepare('SELECT profile_id FROM agent_default_profile WHERE singleton = 1')
  const putDefault = db.prepare('INSERT OR REPLACE INTO agent_default_profile VALUES (1, ?)')
  const putProfile = db.prepare(`INSERT INTO agent_model_profile VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET base_url=excluded.base_url, model=excluded.model, endpoint=excluded.endpoint, options=excluded.options`)
  const readProfile = db.prepare('SELECT * FROM agent_model_profile WHERE id = ?')
  function profileKey(endpoint: URL, id: string) {
    return id === primaryId ? endpoint.href : `profile:${id}:${endpoint.href}`
  }
  function catalog(): ModelCatalog {
    const rows: ModelProfile[] = extraProfiles.all().flatMap(row => {
      const id = String(row.id)
      const { extraModels = [], defaultIndex = 0, ...options } = JSON.parse(String(row.options)) as ServiceOptions
      const baseUrl = String(row.base_url)
      const hasKey = Boolean(credential.get(profileKey(new URL(String(row.endpoint)), id)))
      const primary: ModelProfile = { ...options, id, baseUrl, model: String(row.model), hasKey }
      if (!extraModels.length) return [primary]
      return [primary, ...extraModels.map(item => ({ ...item, name: item.model, baseUrl, hasKey }))]
        .map((item, index) => ({ ...item, serviceId: id, serviceDefault: index === defaultIndex }))
    })
    const legacy = read.get()
    if (legacy && !rows.some(row => row.id === primaryId)) {
      const model = String(legacy.model)
      const baseUrl = String(legacy.baseUrl)
      // These values passed on the DTMaaS gateway. Keep the legacy default's
      // omitted reasoning field, so existing requests still use the service default.
      const levels = new URL(baseUrl).hostname === 'maas-api.antdigital.com' && model === 'qwen3.8-flash'
        ? { low: 'low', xhigh: 'xhigh' } : defaults.levels
      rows.unshift({ ...defaults, levels, id: primaryId, name: model, model, baseUrl,
        hasKey: legacy.ciphertext instanceof Uint8Array })
    }
    const id = getDefault.get()?.profile_id
    const preferred = rows.find(row => row.id === id) || rows.find(row => row.id === primaryId) || rows[0]
    const selected = rows.find(item => item.serviceId === preferred?.id && item.serviceDefault)
    return { profiles: rows, defaultId: selected?.id ?? preferred?.id ?? '' }
  }
  function info(): ModelInfo {
    const { profiles, defaultId } = catalog()
    const row = profiles.find(item => item.id === defaultId)
    return row ? { baseUrl: row.baseUrl, model: row.model, hasKey: row.hasKey } : { baseUrl: '', model: '', hasKey: false }
  }
  function selection(value?: ModelSelection) {
    const { profiles, defaultId } = catalog()
    const profile = profiles.find(item => item.id === (value?.profileId ?? defaultId))
    if (!profile) throw new AgentProblem(409, '请在设置中保存可用的模型，或切换到已配置的模型。')
    const thinking = value?.thinking ?? profile.defaultThinking
    if (thinking !== 'off' && !profile.levels[thinking]) throw new AgentProblem(422, '所选模型不支持此思考等级。')
    return { profile, value: { profileId: profile.id, thinking } }
  }
  function ocrInfo(): OcrInfo {
    const row = readOcr.get()!
    return {
      mode: row.mode as OcrInfo['mode'], sharedModel: String(row.shared_model),
      ...(row.profile_id ? { profileId: String(row.profile_id) } : {}),
      custom: { baseUrl: String(row.base_url), model: String(row.model), hasKey: Boolean(credential.get(row.endpoint)) },
    }
  }
  // Keep legacy main-model addresses intact. Independent OCR has a separate key even at the same URL.
  function credentialId(endpoint: URL, custom: boolean) {
    return custom ? 'ocr:' + endpoint.href : endpoint.href
  }
  let pendingSave: Promise<unknown> = Promise.resolve()
  function enqueue<T>(operation: () => Promise<T>) {
    const write = pendingSave.then(operation)
    pendingSave = write.catch(() => undefined)
    return write
  }
  async function persist(config: ReturnType<typeof parseConfig>, custom: boolean) {
    const id = credentialId(config.endpoint, custom)
    const ciphertext = config.key ? await protectCredential(config.key, id) : undefined
    db.exec('BEGIN IMMEDIATE')
    try {
      if (ciphertext) saveKey.run(id, ciphertext)
      if (config.removeKey) removeKey.run(id)
      const statement = custom ? saveCustom : save
      statement.run(config.baseUrl, config.model, id)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  function draft(body: unknown, signal: AbortSignal, custom: boolean) {
    const config = parseConfig(body)
    const id = credentialId(config.endpoint, custom)
    const ciphertext = config.removeKey ? undefined : credential.get(id)?.ciphertext
    return connection(config.endpoint, config.model, signal, config.key, ciphertext, id)
  }
  function active(signal: AbortSignal, chosen?: ModelSelection, override?: string) {
    const { profile, value } = selection(chosen)
    const endpoint = endpointOf(profile.baseUrl)
    const keyId = profileKey(endpoint, profile.serviceId ?? profile.id)
    return connection(endpoint, override || profile.model, signal, undefined, credential.get(keyId)?.ciphertext, keyId, profile, value.thinking)
  }

  return {
    info, ocrInfo, active, catalog, selection,
    async activeOcr(signal: AbortSignal) {
      const config = ocrInfo()
      if (config.mode === 'off') throw new AgentProblem(409, '请先在设置中启用 OCR 识别。')
      const connection = config.mode === 'shared'
        ? await active(signal, config.profileId ? { profileId: config.profileId, thinking: 'off' } : undefined, config.sharedModel)
        : await draft({ baseUrl: config.custom.baseUrl, model: config.custom.model }, signal, true)
      connection.model.input = ['text', 'image']
      return connection
    },
    saveProfile(body: unknown) {
      const value = profileConfig.safeParse(body).data
      if (!value) throw new AgentProblem(422, '请检查模型名称、接口地址、上下文、最大输出及思考等级配置。')
      const config = parseConfig(value)
      return enqueue(async () => {
        const id = value.id ?? randomUUID()
        const existing = catalog().profiles
        if (value.id && !existing.some(item => item.id === id && (!item.serviceId || item.serviceId === id))) {
          throw new AgentProblem(404, '找不到要编辑的服务。')
        }
        const previous = readProfile.get(id)
        const stored: ServiceOptions | undefined = previous && JSON.parse(String(previous.options))
        const extras = value.extraModels ?? stored?.extraModels ?? []
        const defaultIndex = value.defaultIndex ?? stored?.defaultIndex ?? 0
        if (defaultIndex > extras.length || new Set([config.model, ...extras.map(item => item.model)]).size !== extras.length + 1) {
          throw new AgentProblem(422, '请确保模型名称唯一，并选择有效的默认模型。')
        }
        const extraModels = extras.map(item => {
          if (item.id && !stored?.extraModels?.some(saved => saved.id === item.id)) {
            throw new AgentProblem(409, '服务模型已变更，请刷新后重试。')
          }
          return { ...item, id: item.id ?? randomUUID() }
        })
        if (new Set(extraModels.map(item => item.id)).size !== extraModels.length) {
          throw new AgentProblem(422, '模型编号重复。')
        }
        const keyId = profileKey(config.endpoint, id)
        const ciphertext = config.key ? await protectCredential(config.key, keyId) : undefined
        const { name, contextWindow, maxTokens, levels, defaultThinking, supportsImages } = value
        db.exec('BEGIN IMMEDIATE')
        try {
          if (ciphertext) saveKey.run(keyId, ciphertext)
          if (config.removeKey) removeKey.run(keyId)
          putProfile.run(id, config.baseUrl, config.model, config.endpoint.href,
            JSON.stringify({ name, contextWindow, maxTokens, levels, defaultThinking, supportsImages,
              ...(extraModels.length ? { extraModels, defaultIndex } : {}) }))
          if (value.makeDefault || !getDefault.get()) putDefault.run(value.makeDefault ? id : (read.get() ? primaryId : id))
          db.exec('COMMIT')
        } catch (error) {
          db.exec('ROLLBACK')
          throw error
        }
        return catalog()
      })
    },
    async testProfile(body: unknown, signal: AbortSignal) {
      const value = profileConfig.safeParse(body).data
      if (!value) throw new AgentProblem(422, '请先补全模型配置。')
      const config = parseConfig(value)
      const keyId = profileKey(config.endpoint, value.id ?? '')
      const profile = { ...value, id: value.id || 'probe', hasKey: false }
      const model = await connection(config.endpoint, config.model, signal, config.key,
        config.removeKey ? undefined : credential.get(keyId)?.ciphertext, keyId, profile)
      await probe(model, { role: 'user', content: '连接测试。请只回复：好。', timestamp: Date.now() }, signal, value.defaultThinking)
      return { ok: true }
    },
    save(body: unknown) {
      const config = parseConfig(body)
      return enqueue(async () => {
        await persist(config, false)
        const previous = readProfile.get(primaryId)
        if (previous) putProfile.run(primaryId, config.baseUrl, config.model, config.endpoint.href, previous.options)
        putDefault.run(primaryId)
        return info()
      })
    },
    saveOcr(body: unknown) {
      const config = parseOcr(body)
      return enqueue(async () => {
        if (config.mode === 'custom') {
          await persist(parseConfig(config), true)
        } else {
          if (config.mode === 'shared') {
            selection(config.profileId ? { profileId: config.profileId, thinking: 'off' } : undefined)
            saveOcrMode.run(config.mode, config.model, config.mode, config.profileId ?? null)
          } else saveOcrMode.run(config.mode, null, config.mode, null)
        }
        return ocrInfo()
      })
    },
    async test(body: unknown, signal: AbortSignal) {
      const model = await draft(body, signal, false)
      const message: UserMessage = { role: 'user', content: '连接测试。请只回复：好。', timestamp: Date.now() }
      await probe(model, message, signal)
      return { ok: true }
    },
    async testOcr(body: unknown, signal: AbortSignal) {
      const config = parseOcr(body)
      if (config.mode === 'off') throw new AgentProblem(409, '请先选择 OCR 使用的模型服务。')
      const model = config.mode === 'shared' ? await active(signal,
        config.profileId ? { profileId: config.profileId, thinking: 'off' } : undefined, config.model) : await draft(config, signal, true)
      const sample = import.meta.url.endsWith('.ts') ? '../../public/ocr-test.png' : '../../../dist/ocr-test.png'
      const data = await readFile(new URL(sample, import.meta.url), 'base64')
      model.model.input = ['text', 'image']
      const result = await probe(model, { role: 'user', timestamp: Date.now(), content: [
        { type: 'text', text: '逐字识别图片里的中文和数字，只输出识别到的文字。' },
        { type: 'image', data, mimeType: 'image/png' },
      ] }, signal)
      if (result.normalize('NFKC').replace(/\s+/g, '') !== '知墨4826') {
        throw new AgentProblem(502, '接口已响应，但样图识别结果有误。请检查模型是否支持中文图片识别。')
      }
      return { ok: true }
    },
  }
}

export type ModelConnection = Awaited<ReturnType<typeof connection>>

async function probe(model: ModelConnection, message: UserMessage, signal: AbortSignal, thinking?: ThinkingLevel) {
  const response = await streamSimple(model.model, normalizeContext({ messages: [message] }),
    { ...model.options, signal, maxTokens: Math.min(model.model.maxTokens, thinking && thinking !== 'off' ? 1024 : 256),
      reasoning: thinking === 'off' ? undefined : thinking }).result()
  const text = response.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('').trim()
  if (signal.aborted || response.stopReason !== 'stop' || !text) throw model.failure()
  return text
}

// Runs before request accounting, so the recorded request matches the wire payload.
export function providerPayload(thinking: ThinkingLevel, research = false): SimpleStreamOptions['onPayload'] {
  return (payload, model) => {
    if (model.id !== 'Qwen/Qwen3.5-35B-A3B' || new URL(model.baseUrl).origin !== 'https://api.siliconflow.cn' ||
        !payload || typeof payload !== 'object') return payload
    const tools = 'tools' in payload && Array.isArray(payload.tools) && payload.tools.length
    return {
      ...payload,
      ...(thinking === 'off' ? { enable_thinking: false } : {}),
      ...(research && !tools ? { response_format: { type: 'json_object' } } : {}),
    }
  }
}

async function connection(endpoint: URL, id: string, signal: AbortSignal, draftKey?: string, ciphertext?: unknown,
  keyId = endpoint.href, profile?: ModelProfile, thinking: ThinkingLevel = profile?.defaultThinking ?? 'off') {
  const key = draftKey || (ciphertext instanceof Uint8Array ? await unprotectCredential(ciphertext, keyId, signal) : '')
  signal.throwIfAborted()
  if (!key && !loopback(endpoint)) throw new AgentProblem(409, '请先在模型设置中填写此接口的 API 密钥。')
  const baseUrl = endpoint.href.slice(0, -completionsPath.length)
  const model: Model<'openai-completions'> = {
    id, name: profile?.name ?? id, baseUrl, api: 'openai-completions',
    provider: profile ? `zhimo-${profile.id}` : 'zhimo-compatible', input: profile?.supportsImages ? ['text', 'image'] : ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: Boolean(profile && Object.keys(profile.levels).length),
    contextWindow: profile?.contextWindow ?? defaults.contextWindow, maxTokens: profile?.maxTokens ?? defaults.maxTokens,
    thinkingLevelMap: profile ? Object.fromEntries(thinkingLevels.map(level => [level, profile.levels[level] ?? null])) : undefined,
    compat: {
      supportsStore: false, supportsStrictMode: false, supportsDeveloperRole: false,
      maxTokensField: endpoint.hostname === 'api.openai.com' ? 'max_completion_tokens' : 'max_tokens',
    },
  }
  let status: number | undefined
  const options: SimpleStreamOptions = {
    onPayload: providerPayload(thinking),
    apiKey: 'zhimo-transport', maxRetries: 0, cacheRetention: 'none',
    fetch: async (input, init) => {
      status = undefined
      const url = input instanceof Request ? input.url : String(input)
      if (url !== endpoint.href) throw new AgentProblem(502, '模型请求地址与配置不一致。')
      // The SDK sees only a placeholder. Build the wire headers without inheriting its environment configuration.
      const headers = new Headers({ 'Content-Type': 'application/json', Accept: 'text/event-stream' })
      if (key) headers.set('authorization', `Bearer ${key}`)
      const transportSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
      const requestSignal = transportSignal ? AbortSignal.any([signal, transportSignal]) : signal
      let response: Response
      if (endpoint.protocol === 'http:') {
        if (init?.method !== 'POST' || typeof init.body !== 'string') throw new AgentProblem(502, '本机模型请求格式不兼容。')
        response = await postLoopback(endpoint, init.body, headers, requestSignal)
      } else {
        response = await fetch(endpoint, { ...init, headers, redirect: 'manual', signal: requestSignal })
      }
      status = response.status
      if (!response.ok) {
        // A provider may echo the request or its credentials in an error body.
        void response.body?.cancel().catch(() => undefined)
        return new Response(null, { status })
      }
      if (!response.headers.get('content-type')?.toLowerCase().includes('text/event-stream')) {
        void response.body?.cancel().catch(() => undefined)
        return new Response(null, { status: 502 })
      }
      return new Response(response.body, { status, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } })
    },
  }
  const failure = () => {
    if (signal.aborted) return new AgentProblem(504, '等待模型服务超时或连接已关闭，可以重试。')
    if (status === 401 || status === 403) return new AgentProblem(502, '模型服务拒绝访问，请检查 API 密钥和模型权限。')
    if (status === 402) return new AgentProblem(502, '模型服务要求付费（HTTP 402），请检查账户余额、可用额度和计费设置。')
    if (status === 404) return new AgentProblem(502, '模型或接口未找到，请检查接口地址和模型名称。')
    if (status === 429) return new AgentProblem(502, '模型服务额度不足或请求过于频繁，请稍后重试。')
    if (status && status >= 300 && status < 400) return new AgentProblem(502, '模型服务要求重定向，请填写最终接口地址。')
    if (status && status >= 500) return new AgentProblem(502, '模型服务暂时不可用，请稍后重试。')
    if (status && status >= 400) return new AgentProblem(502, `模型服务拒绝了请求（HTTP ${status}），请确认模型支持流式 Chat Completions 及工具调用。`)
    if (status) return new AgentProblem(502, '模型没有返回完整的流式 Chat Completions 答复，请检查模型与接口。')
    return new AgentProblem(502, '无法连接模型服务，请检查接口地址和服务状态。')
  }
  return { model, options, failure, key, httpStatus: () => status }
}

export { streamSimple }
