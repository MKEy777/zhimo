// Exercise normal exit, aborted client requests, an active QMD job and a slow
// local model. Never start or close the user's normal reader service.
import { chromium } from 'playwright'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { serve } from './fixtures.mjs'

const data=fileURLToPath(new URL('../../.runtime/exit-'+Date.now(),import.meta.url))
const report={date:new Date().toISOString(),exits:[]}
const app=await serve(data)
const browser=await chromium.launch({channel:'chrome',headless:true})
let started=false, disconnected=false
const model=createServer(async(req,res)=>{
  for await(const _ of req) { /* synthetic request */ }
  started=true
  res.once('close',()=>{disconnected=true})
  res.writeHead(200,{'Content-Type':'text/event-stream'})
  res.write('data: {"choices":[{"delta":{"content":"尚未完成的答复"}}]}\n\n')
}).listen(0,'127.0.0.1')
await once(model,'listening')
try{
  const check=async mode=>{
    const start=performance.now()
    await app.stop()
    const ms=Math.round(performance.now()-start)
    const alive=await fetch(app.url+'/api/health').then(r=>r.ok,()=>false)
    report.exits.push({mode,ms,alive})
    console.log(mode,ms,alive)
    assert.equal(alive,false)
    assert(ms<5000)
    await app.start()
    const n=(await app.api('notes')).find(n=>n.id==='probe')
    assert.equal(n?.text,'退出后保留的私密记录')
    assert.equal(n.private,true)
  }
  await app.api('notes/probe',{doc:'ch02',kind:'note',text:'退出后保留的私密记录',private:true},'PUT')
  await check('normal')
  for(let n=1;n<=3;n++) {
    const page=await browser.newPage()
    await page.goto(app.url)
    report.bundle=await page.locator('script[type=module]').first().getAttribute('src')
    await page.locator('.central .paragraph').first().waitFor()
    if (!await page.locator('.tutor-panel').isVisible()) await page.getByRole('button',{name:'导师',exact:true}).click()
    await page.getByLabel('阅读问题').fill('请解释社会必要劳动时间。')
    const request=page.waitForRequest(r=>r.url().endsWith('/tutor/context'))
    await page.getByRole('button',{name:'预览资料',exact:true}).click()
    await request
    await delay(100*n)
    await page.close()
    await check('aborted-preview-'+n)
  }
  const query=app.api('search',{query:'工资为什么跟不上生产率',scope:'all',hybrid:true})
    .catch(error=>({error:error.message}))
  await delay(250)
  await check('during-query')
  report.search=(await query).mode
  await app.api('tutor/settings',{base_url:'http://127.0.0.1:'+model.address().port+'/v1',model:'synthetic'},'PUT')
  const p=await app.api('tutor/context',{doc:'ch02',question:'社会必要劳动时间'})
  const chat=app.api('tutor/chat',{preview_id:p.preview_id,include:[]}).catch(()=>{})
  for(let n=0;n<80 && !started;n++) await delay(50)
  assert(started)
  await check('during-stream')
  await chat
  assert(disconnected)
  report.closedStream=disconnected
  report.passed=true
  console.log('Passed',data)
}finally{
  model.closeAllConnections()
  model.close()
  await browser.close()
  await app.stop()
  writeFileSync(join(data,'report.json'),JSON.stringify(report,null,2))
}
