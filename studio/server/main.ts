import Fastify from 'fastify'
import { createHash, randomUUID } from 'node:crypto'
import staticFiles from '@fastify/static'
import { existsSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { registerReader } from './reader.js'
import { sampleBundle } from './sample.js'
import { loadLegacy } from './library/index.js'
import { registerAgent } from './agent/index.js'
import { registerCommissions } from './commission/index.js'
import { Store } from './commission/store.js'
import { annotationCounts, deleteAnnotations, hasAnnotations, noteSearchRows, registerAnnotations } from './annotations/index.js'
import { registerSearch } from './search/index.js'
import { registerBackup } from './backup/index.js'
import { getOrCreateLibraryRootId, resolveBootstrap } from './backup/bootstrap.js'
import { runMigrations, WORKBENCH_MIGRATION, READING_PREFERENCES_MIGRATION } from './backup/migrate.js'
import { appVersion, diagnostics, registerSystem } from './system/index.js'
import { registerReadingPreferences } from './system/reading-preferences.js'
import { changeJob } from './commission/actions.js'
import { isActive } from './commission/runner.js'
import { modelSettings } from './agent/model.js'
import { installPersonalConcepts, registerWorkbench } from './workbench/index.js'
import { removeRewrites } from './rewrites/schema.js'
import { registerReportGraph } from './report-graph.js'

if (process.env.ZHIMO_DATA_DIR) delete process.env.ZHIMO_PORTABLE_ROOT
const portable = process.env.ZHIMO_PORTABLE_ROOT
const options = { defaultDir: portable ? resolve(portable, '资料') : resolve('.local'), customDir: !!process.env.ZHIMO_DATA_DIR }
const instanceId = process.env.ZHIMO_INSTANCE_ID ||= randomUUID()
const bootId = randomUUID()
const port = Number(process.env.ZHIMO_PORT || 18769)
const host = '127.0.0.1'
async function start() {
  const boot = resolveBootstrap(options)
  const { dataDir } = boot
  const library = portable ? getOrCreateLibraryRootId(options.defaultDir) + ':' + (boot.activeLibraryId ?? 'original')
    : boot.activeLibraryId ?? (boot.customDir ? createHash('sha256').update(dataDir).digest('hex') : 'original')
  const log = diagnostics(dataDir)
  const app = Fastify({bodyLimit: 256 * 1024})
  try {
    mkdirSync(dataDir, { recursive: true })
    const db = new DatabaseSync(join(dataDir, 'studio.sqlite3'))
    app.addHook('onClose', async () => db.close())
    db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;')
    const store = new Store(db)
    runMigrations(db, [WORKBENCH_MIGRATION, READING_PREFERENCES_MIGRATION])
    const bundles = store.shelf([...await loadLegacy(dataDir), sampleBundle()])
    const mutations = new Set<object>()
    app.addHook('onRequest', async (req, res) => {
      const origin = req.headers.origin
      if (req.headers.host !== host + ':' + port || (origin && origin !== 'http://' + req.headers.host))
        return res.code(403).send({error:'请通过知墨本机入口打开。'})
      res.header('X-Content-Type-Options', 'nosniff')
      res.header('X-Frame-Options', 'DENY')
      res.header('Referrer-Policy', 'no-referrer')
      res.header('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
      if (['/', '/index.html'].includes(req.url.split('?')[0])) {
        res.header('Cache-Control', 'no-store')
        res.header('Server-Timing', 'zhimo-instance;desc="' + instanceId + '", zhimo-library;desc="' + library + '"')
      }
      if (req.url.startsWith('/api/')) {
        res.header('Cache-Control','no-store')
        res.header('X-Zhimo-Library', library)
        res.header('X-Zhimo-Instance', instanceId)
        if ((req.headers['x-zhimo-instance'] !== undefined && req.headers['x-zhimo-instance'] !== instanceId) ||
            (req.headers['x-zhimo-library'] !== undefined && req.headers['x-zhimo-library'] !== library))
          return res.code(409).send({ error: '资料库已切换。请复制未保存的内容，刷新后再操作。' })
        if (req.url !== '/api/health' && req.headers['x-zhimo'] !== 'studio')
          return res.code(403).send({error:'请重新打开知墨。'})
        if (!['GET', 'HEAD'].includes(req.method) && !req.url.startsWith('/api/backups') && req.url !== '/api/quit' &&
            !/^\/api\/groups\/[^/]+\/(search|annotations\/export)(\?|$)/.test(req.url)) {
          mutations.add(req)
          req.raw.once('aborted', () => mutations.delete(req))
          res.raw.once('close', () => mutations.delete(req))
        }
      }
    })
    const activeThreads = new Set<string>()
    const activeJob = db.prepare("SELECT 1 FROM commission WHERE json_extract(state, '$.status') IN ('preparing','running') LIMIT 1")
    const busy = () => !!mutations.size || !!activeThreads.size || !!activeJob.get()
    const backup = await registerBackup(app, { db, dataDir, ...options, busy, instanceId, bootId, appVersion })
    registerReadingPreferences(app, db)
    registerSystem(app, !!portable, log)
    app.addHook('onError', async (_req, _res, error) => {
      if (error.code === 'ENOSPC' || ('errcode' in error && error.errcode === 13)) log.record('storage-full')
      else if (!error.statusCode || error.statusCode >= 500) log.record('request-failed')
    })
    app.get('/api/health', async () => ({app:'zhimo-studio', version:1, groups:getBundle.size(), commissions:true,
      offlineReading:true, appVersion, instanceId, bootId, busy:busy() || backup.isMaintenance()}))
    app.post('/api/quit', async (req, res) => {
      if (portable && req.headers['x-zhimo-instance'] !== instanceId)
        return res.code(409).send({error:'知墨已重新启动，请从当前托盘退出。'})
      if (backup.isMaintenance()) return res.code(409).send({error:'资料库正在维护，请稍后退出。'})
      const pause = (req.body as { pause?: boolean } | undefined)?.pause === true
      if (portable && !pause && busy()) return res.code(409).send({error:'有任务在运行，请先暂停。'})
      if (pause && activeJob.get()) {
        const settings = modelSettings(db)
        for (const job of store.list().filter(isActive)) {
          changeJob(store, settings, job, { action:'pause', operationId:randomUUID(), revision:job.revision })
        }
      }
      log.record('shutdown')
      res.raw.once('finish', () => { void app.close() })
      return {ok:true}
    })
    const getBundle = registerReader(app, db, bundles,
      (id, chapter, block) => hasAnnotations(db, id, chapter, block),
      bundle => {
        bundle.group.workbench = true
        installPersonalConcepts(db, bundle)
      })
    const workbench = registerWorkbench(app, db, getBundle)
    registerReportGraph(app, getBundle)
    await registerAgent(app, { db, dataDir, getBundle, activeThreads, workbench, preview: getBundle.preview })
    registerAnnotations(app, db, getBundle)
    const search = registerSearch(app, getBundle, id => noteSearchRows(db, id), { indexDir: join(dataDir, 'search-index') })
    await app.register(registerCommissions, { store, directory: dataDir, reader: getBundle,
      personal: {
        counts(id) {
          const count = (table: string) => Number(db.prepare(`SELECT count(*) AS n FROM ${table} WHERE group_id=?`).get(id)?.n)
          return {
            ...annotationCounts(db, id),
            concepts: count('workbench_concept'),
            preferences: count('workbench_preference'),
            revisions: count('rewrite_revision'),
            artifacts: count('agent_artifact'),
          }
        },
        busy: id => [...activeThreads].some(key => JSON.parse(key)[0] === id),
        remove(id) {
          deleteAnnotations(db, id)
          removeRewrites(db, id)
          workbench.remove(id)
        },
        evict: search.evict,
      } })
    if (existsSync('dist/index.html')) await app.register(staticFiles, {root:resolve('dist'), cacheControl:false})
    const address = await app.listen({ host, port })
    boot.confirmHealthy(db)
    log.record('started')
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void app.close() })
    console.log('知墨已启动', address)
  } catch (error) {
    log.record('startup-failed')
    await app.close().catch(() => undefined)
    if (!boot.failBoot(error)) throw error
    log.record('rollback')
    console.warn('恢复库启动失败，正在回到上一次可用的资料库。')
    await start()
  }
}

await start().catch(error => {
  if (!portable) throw error
  console.error(error?.code === 'EADDRINUSE' ? 'EADDRINUSE' : error?.code === 'ENOSPC' ? 'ENOSPC' : 'STARTUP_FAILED')
  process.exitCode = 1
})
