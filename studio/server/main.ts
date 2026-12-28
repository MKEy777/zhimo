import Fastify from 'fastify'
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

const dataDir = resolve(process.env.ZHIMO_DATA_DIR || '.local')
const port = Number(process.env.ZHIMO_PORT || 18769)
const host = '127.0.0.1'
mkdirSync(dataDir, { recursive: true })
const db = new DatabaseSync(join(dataDir, 'studio.sqlite3'))
db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;')
const store = new Store(db)
const bundles = store.shelf([...await loadLegacy(dataDir), sampleBundle()])
const app = Fastify({bodyLimit: 256 * 1024})
app.addHook('onClose', async () => db.close())
app.addHook('onRequest', async (req, res) => {
  const origin = req.headers.origin
  if (req.headers.host !== host + ':' + port || (origin && origin !== 'http://' + req.headers.host))
    return res.code(403).send({error:'请通过知墨本机入口打开。'})
  res.header('X-Content-Type-Options', 'nosniff')
  res.header('X-Frame-Options', 'DENY')
  res.header('Referrer-Policy', 'no-referrer')
  res.header('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
  if (req.url.startsWith('/api/')) {
    res.header('Cache-Control','no-store')
    if (req.url !== '/api/health' && req.headers['x-zhimo'] !== 'studio')
      return res.code(403).send({error:'请重新打开知墨。'})
  }
})
app.get('/api/health', async () => ({app:'zhimo-studio', version:1, groups:getBundle.size(), commissions:true}))
app.post('/api/quit', async (_req, res) => {
  res.raw.once('finish', () => { void app.close() })
  return {ok:true}
})
const getBundle = registerReader(app, db, bundles)
await registerAgent(app, { db, dataDir, getBundle })
await app.register(registerCommissions, { store, directory: dataDir, reader: getBundle })
if (existsSync('dist/index.html')) await app.register(staticFiles, {root:resolve('dist')})
for (const signal of ['SIGINT','SIGTERM']) process.once(signal, () => { void app.close() })
console.log('知墨已启动', await app.listen({host,port}))
