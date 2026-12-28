// Substitute only the test server's QMD executable. The server still runs its
// regular subprocess, disconnect monitoring, admission lock and HTTP routes.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, delimiter } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'
import { serve } from './fixtures.mjs'

const data=fileURLToPath(new URL('../../.runtime/cancel-'+Date.now(),import.meta.url))
const log=join(data,'events.jsonl')
const shim=join(data,'slow-qmd')
const bin=join(shim,'node_modules','@tobilu','qmd','bin')
mkdirSync(bin,{recursive:true})
writeFileSync(log,'')
writeFileSync(join(shim,'qmd.cmd'),'@exit /b 2\r\n')
writeFileSync(join(bin,'qmd'),[
  "const fs=require('node:fs')",
  'const record=(action)=>fs.appendFileSync('+JSON.stringify(log)+',JSON.stringify({pid:process.pid,action})+"\\n")',
  "record('start')",
  "setTimeout(()=>{record('finish');process.stdout.write('[]')},20000)",
].join('\n'))
const oldPath=process.env.PATH
process.env.PATH=shim+delimiter+oldPath
const app=await serve(data)
process.env.PATH=oldPath
const browser=await chromium.launch({channel:'chrome',headless:true})
const report={events:[],tests:[],errors:[]}
const events=()=>readFileSync(log,'utf8').trim().split('\n').filter(Boolean).map(line=>JSON.parse(line))
function alive(pid){
  try {process.kill(pid,0);return true}
  catch(err){if(err.code==='ESRCH')return false;throw err}
}
try {
  const page=await browser.newPage({viewport:{width:1440,height:900}})
  page.setDefaultTimeout(5000)
  page.on('pageerror',e=>report.errors.push(e.message))
  await page.addInitScript(()=>{
    const call=window.fetch.bind(window)
    window.calls=[]
    window.fetch=(path,options)=>{
      if(['/api/tutor/context','/api/search'].includes(path)) window.calls.push(path)
      return call(path,options)
    }
  })
  await page.goto(app.url)
  await page.locator('.central .paragraph').first().waitFor()
  report.bundle=await page.locator('script[type=module]').first().getAttribute('src')
  const button=name=>page.getByRole('button',{name,exact:true})
  for (const mode of ['preview','search','preview']) {
    const previous=events().length
    if(mode==='preview'){
      await button('导师').click()
      await page.getByLabel('阅读问题').fill('测试取消导师材料检索')
      await button('预览资料').click()
    }else{
      await page.keyboard.press('Control+k')
      await page.getByLabel('搜索词').fill('测试取消全部资料检索')
      await page.getByLabel('搜索词').press('Enter')
    }
    for(let i=0;i<120 && events().length===previous;i++) await delay(40)
    const child=events()[previous]
    assert.ok(child && child.action==='start' && alive(child.pid),'Slow test job was not started')
    const start=performance.now()
    await button(mode==='preview'?'取消检索':'取消').click()
    for(let i=0;i<75 && alive(child.pid);i++)await delay(40)
    const ms=Math.round(performance.now()-start)
    await delay(250)
    const calls=await page.evaluate(()=>window.calls.splice(0))
    const test={mode,calls,ms,workerStopped:!alive(child.pid)}
    report.tests.push(test)
    console.log(test)
    assert.equal(calls.length,1,'Cancelling submitted a second request')
    assert(test.workerStopped && ms<3000,'Cancelled worker is still active')
    assert.equal(events().length,previous+1)
    if (mode==='preview') {
      await button('预览资料').waitFor()
      assert.equal(await page.getByLabel('阅读问题').inputValue(),'测试取消导师材料检索')
      await button('关闭侧栏').click()
    } else {
      assert.equal(await button('取消').count(),0)
      await button('关闭窗口').click()
    }
  }
  assert.deepEqual(report.errors,[])
  report.passed=true
  console.log('Passed',data)
}finally{
  await browser.close()
  await app.stop()
  report.events=events()
  writeFileSync(join(data,'report.json'),JSON.stringify(report,null,2))
}
