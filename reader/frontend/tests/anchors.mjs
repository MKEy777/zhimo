// Exhaustive browser check for the knowledge index and the actual reflowed passages.
import { chromium } from 'playwright'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { serve } from './fixtures.mjs'

const data = fileURLToPath(new URL('../../.runtime/anchors-'+Date.now(),import.meta.url))
const app = await serve(data)
const browser = await chromium.launch({channel:'chrome',headless:true})
const report = {checked:0, corrected:0, candidates:0, failures:[], started:new Date().toISOString()}
const persist = () => writeFileSync(join(data,'result.json'), JSON.stringify(report,null,2))
try {
  const page = await browser.newPage({viewport:{width:1440,height:900}})
  page.on('pageerror', e=>report.failures.push(e.message))
  page.on('response', r=>{if (r.status()>=400 && r.url().includes('/api/')) report.failures.push(r.url() + ' ' +r.status())})
  const claims = await app.api('claims')
  const urls = claims.flatMap((c,ci)=>c.anchors.flatMap((a,ai)=>a.locations.map((loc,li)=>({
    ci,ai,li,id:a.id,doc:loc.doc,i:loc.i,quote:a.quote,nth:loc.nth,
    corrected:a.corrected,multiple:a.locations.length>1,
  }))))
  await page.goto(app.url)
  await page.locator('.central [data-block]').first().waitFor()
  report.bundle=await page.locator('script[type=module]').first().getAttribute('src')
  report.claims=claims.length
  report.anchors=claims.reduce((sum,c)=>sum+c.anchors.length,0)
  console.log('Testing',urls.length,'passage locations in',data)
  for (const u of urls) {
    const result=await page.evaluate(async u=>{
      const until=async fn=>{
        for (let i=0;i<120;i++){
          const value=fn()
          if(value)return value
          await new Promise(resolve=>requestAnimationFrame(resolve))
        }
        throw new Error('UI timed out')
      }
      const clickByLabel=(selector,label)=>Array.from(document.querySelectorAll(selector))
        .find(b=>b.textContent.trim()===label)?.click()
      clickByLabel('.app-header nav button','知识库')
      await until(()=>document.querySelector('.knowledge .tabs'))
      clickByLabel('.knowledge .tabs button','核心命题')
      const claim=await until(()=>document.querySelectorAll('.knowledge .claim')[u.ci])
      claim.open=true
      const group=claim.querySelectorAll('.source-quote')[u.ai]
      if(!group?.textContent.includes(u.quote)) return 'wrong claim text'
      const button=group.querySelectorAll('button')[u.li]
      if(!button) return 'missing source'
      button.click()
      await until(()=>!document.querySelector('.dialog-knowledge'))
      const selector='.knowledge-pane [data-doc="'+u.doc+'"][data-block="'+u.i+'"]'
      // A cached adjacent passage may be highlighted before the pane finishes
      // loading its neighbours and scrolls to the target. Check the settled view.
      const visible=()=>{
        const node=document.querySelector(selector)
        if (!node) return false
        const fragments=[...node.querySelectorAll('.found-text')]
        if(fragments.map(f=>f.textContent).join('')!==u.quote) return false
        const frame=node.closest('.paper-scroll').getBoundingClientRect()
        return fragments.some(el=>[...el.getClientRects()].some(r=>
          r.bottom>frame.top && r.top<frame.bottom && r.right>frame.left && r.left<frame.right))
      }
      await until(visible)
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))
      if(!visible()) return 'highlight moved out of view after layout'
      return ''
    },u).catch(e=>String(e).slice(0,170))
    if(result) {
      report.failures.push({id:u.id,doc:u.doc,i:u.i,candidate:u.li,error:result})
      if (report.failures.length<=3) await page.screenshot({path:join(data,'failure-'+report.checked+'.png')})
      await page.keyboard.press('Escape')
      if (report.failures.length>12) throw new Error('Repeated browser errors')
    }
    report.checked++
    if(u.corrected)report.corrected++
    if(u.multiple)report.candidates++
    if(report.checked%50===0){
      console.log('Checked',report.checked,'failures',report.failures.length)
      persist()
    }
  }
  assert.equal(report.anchors,597)
  assert.equal(report.claims,277)
  assert.equal(report.checked,598)
  assert.equal(report.corrected,5)
  assert.equal(report.candidates,2)
  assert.deepEqual(report.failures,[])
  report.completed=new Date().toISOString()
  console.log(report)
} finally {
  persist()
  await browser.close()
  await app.stop()
}
