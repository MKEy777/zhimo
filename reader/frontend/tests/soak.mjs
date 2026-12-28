// Optional long-running desktop reading test. No access to user settings or the live DB.
import { chromium } from 'playwright'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import assert from 'node:assert/strict'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const data = join(root,'reader','.runtime','soak-'+Date.now())
mkdirSync(data,{recursive:true})
const ms = Number(process.env.ZHIMO_SOAK_MINUTES || 120)*60000
const port = Number(process.env.ZHIMO_SOAK_PORT || 18897)
const url = 'http://127.0.0.1:'+port
const report={minutes:ms/60000, started:new Date().toISOString(), samples:[], errors:[], steps:0}
const persist=()=>writeFileSync(join(data,'result.json'),JSON.stringify(report,null,2))
const proc=spawn(join(root,'.venv','Scripts','python.exe'),['-B','-m','reader','--no-open','--data',data,'--port',String(port)],
  {cwd:root,stdio:'inherit',windowsHide:true})
const browser=await chromium.launch({channel:'chrome',headless:true})
try {
  const page=await browser.newPage({viewport:{width:1366,height:850}})
  page.on('pageerror',e=>report.errors.push(e.message))
  page.on('response',r=>{ if(r.status()>=400 && r.url().includes('/api/')) report.errors.push(r.url()+' '+r.status()) })
  for(let i=0;i<80;i++){
    if(proc.exitCode!==null) throw new Error('Test server exited')
    if(await fetch(url+'/api/health').then(r=>r.ok,()=>false)) break
    await page.waitForTimeout(150)
  }
  await page.goto(url)
  report.bundle=await page.locator('script[type=module]').first().getAttribute('src')
  report.browser=browser.version()
  const paper=page.locator('.central .paper-scroll')
  await page.locator('.central .paragraph').first().waitFor()
  const call=(path,method='GET',body)=>page.evaluate(async([path,method,body])=>{
    const token=document.querySelector('meta[name=zhimo-token]').content
    const res=await fetch('/api/'+path,{method,headers:{'X-Zhimo':token,'Content-Type':'application/json'},body:body && JSON.stringify(body)})
    return res.json()
  },[path,method,body])
  const settings=await call('diagnostics')
  assert.equal(settings.folder,data)
  report.revision=(await call('library')).revision
  await page.locator('.app-header nav button').filter({hasText:'书库'}).click()
  await page.locator('.cover').nth(1).click()
  await page.locator('.book-details button.primary').first().click()
  await page.locator('.central [data-doc=b02-1]').first().waitFor()
  const cdp=await page.context().newCDPSession(page)
  await cdp.send('Performance.enable')
  await page.mouse.move(725,480)
  const start=performance.now()
  let next=0,frames=[],last='',idle=0
  const seen=new Set()
  do {
    const t=performance.now()
    await page.mouse.wheel(0,580)
    const current=await paper.evaluate(async el=>{
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))
      const node=Array.from(el.querySelectorAll('[data-block]')).find(n=>n.getBoundingClientRect().bottom>160)
      return {id:node?.dataset.doc,i:node?.dataset.block,slices:el.querySelectorAll('[data-part]').length,
        pos:Math.round(el.scrollTop),height:el.scrollHeight}
    })
    const tick=performance.now()-t
    frames.push(tick)
    assert.ok(current.id && current.i!==undefined && current.slices<=8)
    const signature=[current.id,current.i,current.pos].join('/')
    idle = signature===last ? idle+1:0
    assert.ok(idle<8,'No visible text movement for eight scrolls')
    last=signature
    seen.add(current.id)
    report.steps++
    let elapsed=performance.now()-start
    if(elapsed>=next || elapsed>=ms){
      frames.sort((a,b)=>a-b)
      const {metrics}=await cdp.send('Performance.getMetrics')
      const values=Object.fromEntries(metrics.map(entry=>[entry.name,entry.value]))
      const sample={seconds:Math.round(elapsed/1000),step:report.steps, ...current,
        jsMB:Math.round(values.JSHeapUsedSize/1048576),domNodes:values.Nodes,visibleBlocks:await paper.locator('[data-block]').count(),
        p95ms:Math.round(frames[Math.floor(frames.length*.95)])}
      report.samples.push(sample)
      report.documents=[...seen]
      console.log(JSON.stringify(sample))
      persist()
      next+=300000
      frames=[]
    }
    if(elapsed>=ms) break
    await page.waitForTimeout(Math.min(ms-elapsed,Math.max(0,1750-tick)))
  } while(true)
  await page.waitForTimeout(800)
  const state=await call('state')
  assert.ok(state.progress[state.settings.lastDoc]?.pos)
  assert.equal(report.errors.length,0)
  if(ms>=7200000) {
    for(const id of ['b02-1','b02-2','b02-3']) assert(seen.has(id),'Missing volume '+id)
    assert(report.steps>=3800,'Insufficient active scrolling time')
    assert(report.samples.at(-1).seconds>=7200,'Incomplete test')
  }
  report.completed=new Date().toISOString()
  report.lastDoc=state.settings.lastDoc
  report.lastBlock=state.progress[report.lastDoc].pos.i
  await call('quit','POST',{})
  console.log('Completed',data)
} catch (err) {
  report.errors.push(err.stack)
  throw err
} finally {
  persist()
  await browser.close()
  for(let i=0;i<60 && proc.exitCode===null && report.completed;i++) await new Promise(r=>setTimeout(r,100))
  if(proc.exitCode===null) proc.kill()
}
