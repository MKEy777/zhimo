// Exercise every independently authored term and every resolved source, through the reader UI.
import { chromium } from 'playwright'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { serve } from './fixtures.mjs'

const data=fileURLToPath(new URL('../../.runtime/terms-'+Date.now(),import.meta.url))
const app=await serve(data)
const browser=await chromium.launch({channel:'chrome',headless:true})
const report={started:new Date().toISOString(),entries:0,expected:0,checked:0,failures:[]}
const persist=()=>writeFileSync(join(data,'sources.json'),JSON.stringify(report,null,2))
try {
  const lib=await app.api('library')
  assert.deepEqual(lib.lexiconProblems,[])
  const entries=Object.values(lib.docs).filter(d=>d.kind==='term')
  assert.ok(entries.length)
  report.revision=lib.revision
  report.expected=entries.reduce((n,t)=>n+t.citations.length,0)
  console.log(data,entries.length,'terms and',report.expected,'citations')
  const page=await browser.newPage({viewport:{width:1440,height:900}})
  page.on('pageerror',error=>report.failures.push(String(error)))
  page.on('request',req=>{if(new URL(req.url()).origin!==app.url)report.failures.push('external request')})
  await page.goto(app.url)
  await page.locator('.central [data-block]').first().waitFor()
  report.bundle=await page.locator('script[type=module]').first().getAttribute('src')
  for (const term of entries) {
    const result=await page.evaluate(async t=>{
      const q=s=>document.querySelector(s)
      const frame=()=>new Promise(resolve=>requestAnimationFrame(resolve))
      const until=async(fn,message)=>{
        for(let i=0;i<140;i++){
          const value=fn()
          if(value)return value
          await frame()
        }
        throw new Error(message)
      }
      let verified=0
      try {
        const open=[...document.querySelectorAll('.app-header nav button')].find(b=>b.textContent.trim()==='知识库')
        open.click()
        const row=await until(()=>q('.knowledge [data-entry="'+t.id+'"] button'),'missing entry')
        row.click()
        await until(()=>!q('.dialog-knowledge') && q('.knowledge-pane h2')?.textContent===t.title,'wrong heading')
        for(const [index,c] of t.citations.entries()){
          const target=await until(()=>q('.knowledge-pane [data-term-source="'+index+'"]'),'no citation button')
          target.click()
          const visible=()=>{
            const node=q('.knowledge-pane [data-doc="'+c.doc+'"][data-block="'+c.i+'"]')
            if(!node)return false
            const marked=[...node.querySelectorAll('.found-text')]
            if(marked.map(x=>x.textContent).join('')!==c.quote)return false
            const frame=node.closest('.paper-scroll').getBoundingClientRect()
            return marked.some(x=>[...x.getClientRects()].some(r=>r.top<frame.bottom&&r.bottom>frame.top&&r.right>frame.left&&r.left<frame.right))
          }
          await until(visible,'passage not visible or mismatched')
          await frame()
          await frame()
          if(!visible())throw new Error('layout drift')
          q('.knowledge-pane [aria-label="返回查阅"]').click()
          await until(()=>q('.knowledge-pane h2')?.textContent===t.title,'return failed')
          verified++
        }
        q('.knowledge-pane [aria-label="关闭侧栏"]').click()
        await until(()=>!q('.knowledge-pane'),'panel stayed open')
        return {verified}
      }catch(error){return {verified,error:String(error)}}
    },term)
    report.checked+=result.verified
    report.entries++
    if(result.error){
      report.failures.push({term:term.id,index:result.verified,error:result.error})
      if(report.failures.length<4)await page.screenshot({path:join(data,'fail-'+term.id+'.png')})
      await page.keyboard.press('Escape')
      if(report.failures.length>8)throw new Error('Repeated failures')
    }
    if(report.entries%25===0){console.log(report.entries,report.checked,report.failures.length);persist()}
  }
  assert.deepEqual(report.failures,[])
  assert.equal(report.expected,report.checked)
  report.completed=new Date().toISOString()
  console.log(report)
}finally{
  persist()
  await browser.close()
  await app.stop()
}
