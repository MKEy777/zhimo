import assert from 'node:assert/strict'
import { appendFile, cp, readFile, rm, rename } from 'node:fs/promises'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { chromium, expect } from '@playwright/test'
import { arg, cleanRoot, launcher, sandbox, start, until } from './test-app.mjs'

const candidate = cleanRoot()
const extension = arg('qmd') && resolve(arg('qmd'))
const results = {}
const active = new Set()
const run = async root => {const app = await start(root); active.add(app); return app}
const stop = async app => {await app.stop(); active.delete(app)}
async function command(root, args, expected=0) {
  const [code] = await once(launcher(root,...args),'exit',{signal:AbortSignal.timeout(40000)})
  assert.equal(code,expected)
}
async function read(app,browser) {
  let outgoing = 0
  const page = await browser.newPage({viewport:{width:1366,height:830}})
  const errors = []
  try {
    page.on('pageerror',err=>errors.push(err.name))
    await page.route('**/*',route=>{
      if (new URL(route.request().url()).origin === app.origin) return route.continue()
      outgoing++
      return route.abort()
    })
    const button = name => page.getByRole('button',{name,exact:true})
    await page.goto(app.origin)
    const link = page.getByRole('link',{name:'开始试读',exact:true})
    await link.waitFor()
    results.shelfMs = Math.round(performance.now()-app.t)
    const identity = await page.evaluate(()=>Object.fromEntries(performance.getEntriesByType('navigation')[0].serverTiming.map(x=>[x.name,x.description])))
    assert.equal(identity['zhimo-instance'],app.health.instanceId)
    assert.match(identity['zhimo-library'],/^[a-f0-9-]+:original$/)
    const t = performance.now()
    await link.click()
    await button('核验引文 1').first().waitFor()
    results.readMs = Math.round(performance.now()-t)
    await button('核验引文 1').first().click()
    await expect(page.locator('.source-paper mark')).toContainText('舟')
    await button('返回读本').click()
    await button('概念索引').click()
    await button('关系图').click()
    await expect(page.locator('.react-flow')).toBeVisible()
    await page.goto(app.origin+'/?view=tasks')
    await expect(page.getByRole('dialog',{name:'编书委托'})).toBeVisible()
    await page.goto(app.origin+'/?view=diagnostics')
    await button('导出诊断').waitFor()
    assert.equal(outgoing,0)
    assert.deepEqual(errors,[])
    return identity['zhimo-library']
  } finally { await page.close() }
}
const json = (body,method='POST') => ({body:JSON.stringify(body),method,headers:{'Content-Type':'application/json'}})
const note = 'groups/learning/annotations'
const pref = {version:1,readingPreferences:{size:23,theme:'night'},recentGroup:'learning'}
async function backup(app,library) {
  await app.api(note,json({kind:'note',body:'备份前'}))
  const record = await app.api('backups',json({includeBrowserSettings:true}))
  const path = 'backups/'+record.id
  await until(async function backupReady(){
    const job = await app.api(path)
    assert.ok(['running','ready'].includes(job.state))
    return job.state==='ready'
  })
  const bytes = await (await app.request(path+'/download')).arrayBuffer()
  const {preflightId,archiveSha256} = await app.api('backups/preflight',{method:'POST',
    headers:{'Content-Type':'application/octet-stream'},body:bytes})
  const {libraryId} = await app.api('backups/restore',json({preflightId,archiveSha256,confirm:true}))
  await app.api(note,json({kind:'note',body:'备份后'}))
  const switched = await app.api('backups/switch',json({libraryId,confirm:true}))
  assert.ok(switched.restarting)
  await until(async function newBoot(){
    const health = await app.api('health').catch(()=>null)
    return health && health.instanceId===app.health.instanceId && health.bootId!==app.health.bootId
  },45000,300)
  const state = await app.request('backups/overview')
  assert.equal(state.headers.get('x-zhimo-library'),library.split(':')[0]+':'+libraryId)
  assert.equal((await state.json()).stats.annotations,1)
  assert.equal((await app.request('backups/overview',{headers:{'X-Zhimo-Library':library}})).status,409)
  assert.deepEqual(await app.api('reading-preferences'),pref)
  console.log('Restored snapshot and rejected stale library')
}
const root = await sandbox(candidate,'知墨 测试一')
const other = join(dirname(root),'知墨 测试二')
const moved = join(dirname(root),'搬迁 副本')
const browser = await chromium.launch({channel:'chrome',headless:true}).catch(()=>chromium.launch())
const conflict = createServer(socket=>socket.destroy())
try {
  await new Promise((res,rej)=>conflict.once('error',e=>e.code==='EADDRINUSE'?res():rej(e)).listen(18769,'127.0.0.1',res))
  const app = await run(root)
  assert.notEqual(app.origin,'http://127.0.0.1:18769')
  const library = await read(app,browser)
  results.serviceMs=app.ms
  const t = performance.now()
  await command(root,[])
  results.reuseMs=Math.round(performance.now()-t)
  assert.equal((await app.api('health')).bootId,app.health.bootId)
  console.log('Offline, port fallback, second launch',results)
  const info = await app.api('system/info')
  assert.equal(info.retrieval.mode,'basic')
  assert.ok(info.portable)
  for (const path of ['/','/index.html?view=tasks','/?view=diagnostics']) {
    const res=await fetch(app.origin+path)
    assert.match(res.headers.get('server-timing'),/zhimo-library/)
    assert.equal(res.headers.get('cache-control'),'no-store')
  }
  for (const path of ['licenses.txt','privacy.html','guide.html']) assert.ok((await fetch(app.origin+'/help/'+path)).ok)
  const diag = await app.api('system/diagnostics/export',{method:'POST'})
  assert.ok(!/Users[\\/]|token|\.sqlite|ciphertext/i.test(JSON.stringify(diag)))
  assert.equal((await app.request('quit',{method:'POST',headers:{'X-Zhimo-Instance':'other'}})).status,409)
  await app.api('reading-preferences',json(pref,'PUT'))
  await cp(candidate,other,{recursive:true})
  const second = await run(other)
  assert.notEqual(second.origin,app.origin)
  assert.notEqual(second.health.instanceId,app.health.instanceId)
  assert.deepEqual(await second.api('reading-preferences'),{version:1})
  assert.equal((await second.request('reading-preferences',{...json(pref,'PUT'),headers:{...json(pref).headers,...app.headers}})).status,409)
  await stop(second)
  await backup(app,library)
  await stop(app)
  await cp(root,moved,{recursive:true})
  const copy = await run(moved)
  assert.equal((await copy.api('backups/overview')).stats.annotations,1)
  assert.deepEqual(await copy.api('reading-preferences'),pref)
  await stop(copy)
  await command(moved,['--rollback'])
  const after = await run(moved)
  assert.equal((await after.api('backups/overview')).stats.annotations,2)
  assert.equal((await after.request('health')).headers.get('x-zhimo-library'),library)
  await stop(after)
  console.log('Moved restored data and rolled back')
  const entry = join(other,'程序','build','server','main.js')
  await rename(entry,entry+'.missing')
  await command(other,[],1)
  if (extension) {
    const ext = join(moved,'扩展','qmd')
    await cp(extension,ext,{recursive:true})
    const loaded = await run(moved)
    assert.equal((await loaded.api('system/info')).retrieval.mode,'qmd')
    await stop(loaded)
    await appendFile(join(ext,'entry.mjs'),'\n// changed')
    const broken = await run(moved)
    assert.deepEqual((await broken.api('system/info')).retrieval,{mode:'basic',status:'invalid'})
    await stop(broken)
    console.log('Extension verified and tampering detected')
  }
  console.log(JSON.stringify(results))
  if (results.shelfMs>8000 || results.readMs>1000 || results.reuseMs>2000) throw Error('Portable performance budget exceeded')
} finally {
  if(conflict.listening) conflict.close()
  await browser.close()
  for (const app of active) await stop(app)
  await rm(dirname(root),{recursive:true,force:true,maxRetries:6,retryDelay:500})
}
