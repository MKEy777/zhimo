import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { chromium, expect } from '@playwright/test'
import { sampleBundle } from '../../build/server/sample.js'
import { unprotectCredential } from '../../build/server/agent/credential.js'
import { arg, cleanRoot, sandbox, start, until } from './test-app.mjs'

if (!process.argv.includes('--live')) throw Error('Real model use requires --live. Use tests/p7-ui.test.ts for the offline simulation.')
const candidate = cleanRoot()
const sample = sampleBundle()
const input = sample.sources.map((source,i) => ({ name: i ? '韩愈-师说.md':'荀子-劝学.txt',
  text:source.blocks.map(b=>b.text).join('\n\n') }))
assert.deepEqual(sample.sources.map(s=>s.id),['learning-xunzi','learning-han'])
const question = '自学与请教分别在什么时候有用？请比较两篇原文，说明练习和借助他人的关系。'

async function configure(dialog) {
  const db = new DatabaseSync('.local/studio.sqlite3',{readOnly:true})
  try {
    const row = db.prepare('SELECT base_url,model,endpoint FROM agent_model WHERE singleton=1').get()
    if (!row) throw Error('No configured model')
    const encrypted = db.prepare('SELECT ciphertext FROM agent_credential WHERE endpoint=?').get(row.endpoint)
    await dialog.getByLabel('接口地址').fill(row.base_url)
    await dialog.getByLabel('模型名称').fill(row.model)
    if (encrypted) {
      const plain = await unprotectCredential(encrypted.ciphertext,row.endpoint,AbortSignal.timeout(12000))
      try { await dialog.getByLabel('API 密钥').fill(plain) }
      catch { throw Error('Unable to enter protected credential') }
    }
    return row.model
  } finally { db.close() }
}

async function exercise(mode, browser) {
  const deep = mode === 'deep'
  const root = await sandbox(candidate,deep?'外部原著':'沿用示例')
  let app, page
  const clicks = []
  const requests = []
  const result = {mode}
  const step = name => { result[name] = Math.round(performance.now() - app.t); console.log(mode,name,result[name]) }
  try {
    page = await browser.newPage({viewport:{width:1366,height:840}})
    page.setDefaultTimeout(30000)
    app = await start(root)
    const { origin, api } = app
    await page.route('**/*',route=>{
      const url = new URL(route.request().url())
      if (url.origin === origin) {
        if (url.pathname.endsWith('/actions')) clicks.push(route.request().postDataJSON().action)
        return route.continue()
      }
      requests.push(url.protocol)
      return route.abort()
    })
    const button = name => page.getByRole('button',{name,exact:true})
    const dialog = name => page.getByRole('dialog',{name,exact:true})
    await page.goto(origin)
    await button('新建书组').waitFor()
    step('shelfMs')
    if (deep) {
      const transfer = await page.evaluateHandle(rows=>{
        const files = new DataTransfer()
        for (const row of rows) files.items.add(new File([row.text],row.name,{type:'text/plain'}))
        return files
      },input)
      await page.locator('.shelf-screen').dispatchEvent('drop',{dataTransfer:transfer})
      await transfer.dispose()
    } else await page.locator('.shelf-reresearch').first().click()
    const creation = dialog('新建书组')
    await creation.getByRole('radio',{name:deep?'深度精读':'轻量研究'}).check()
    await creation.getByLabel(/想读懂什么/).fill(question)
    await creation.getByRole('button',{name:'配置主模型'}).click()
    const quick = dialog('配置主模型')
    result.model = await configure(quick)
    const probe = page.waitForResponse(response =>
      response.url() === origin + '/api/models/test' && response.request().method() === 'POST')
    await button('测试并保存').click()
    const response = await probe
    if (!response.ok()) {
      // Only classify errors issued by Studio. Never log the request or credentials.
      const { error } = await response.json().catch(() => ({}))
      const reasons = ['HTTP 402', '限流', '额度不足', '拒绝访问', '未找到', '无法连接', '超时', '暂时不可用', '没有返回完整', '凭据']
      const reason = reasons.find(label => typeof error === 'string' && error.includes(label))
      throw Error(`模型测试 HTTP ${response.status()} ${reason ?? '连接测试失败'}`)
    }
    await quick.waitFor({state:'hidden',timeout:30000})
    step('configuredMs')
    await expect(creation.getByLabel(/想读懂什么/)).toHaveValue(question)
    const created = page.waitForResponse(r=>r.url()===origin+'/api/commissions' && r.request().method()==='POST')
    await button('创建书组').click()
    const { id } = await (await created).json()
    const path = 'commissions/'+id
    await button('拟定研究计划').click()
    const plan = dialog('编书委托').getByRole('region',{name:'研究计划'})
    await plan.getByLabel('研究主题').waitFor({timeout:150000})
    step('planMs')
    const ready = await api(path)
    assert.equal(ready.mode,mode)
    assert.equal(ready.status,'needs_confirmation')
    assert.equal(ready.materials.length,2)
    const confirmation = page.waitForResponse(r=>r.url()===origin+'/api/'+path+'/actions' && r.request().method()==='POST')
    const prior = new Set((await api(path+'/tasks')).map(t=>t.id))
    await button('开始研究').click()
    const running = await (await confirmation).json()
    assert.equal(running.status,'running')
    await until(async function workRecorded(){ return (await api(path+'/tasks')).some(t=>!prior.has(t.id)) },90000,150)
    step('runningMs')
    assert.deepEqual(clicks,['outline','confirm'])
    assert.deepEqual(requests,[])
    await page.close()
    let last
    const finished = await until(async function publication(){
      const state = await api(path)
      if (last !== state.stage) { last = state.stage; console.log(mode,state.status,last) }
      if (!['running','published'].includes(state.status)) throw Error(mode + ' stopped: ' + state.status + ' / ' + state.stage)
      return state.status==='published' && state
    },3600000,2000)
    step('publishedMs')
    const group = await api('groups/'+finished.id)
    result.chapters = group.chapters.length
    result.citations = Object.keys(group.citations).length
    assert.ok(result.chapters>=1 && result.citations>=1)
    result.tasks = (await api(path+'/tasks')).length
    console.log(JSON.stringify(result))
    return result
  } finally {
    await page?.close().catch(()=>{})
    await app?.stop()
    await rm(dirname(root),{recursive:true,force:true,maxRetries:6,retryDelay:500})
  }
}

const browser = await chromium.launch({channel:'chrome',headless:true}).catch(()=>chromium.launch())
try {
  const modes = arg('mode') ? [arg('mode')] : ['light','deep']
  const results = []
  for (const mode of modes) {
    assert.ok(['light','deep'].includes(mode))
    try { results.push(await exercise(mode,browser)) }
    catch (error) { console.error(mode,error.message.split('\n').slice(0,8).join(' ')); process.exitCode = 1 }
  }
  if (results.some(row=>row.runningMs>180000)) process.exitCode=1
} finally { await browser.close() }
