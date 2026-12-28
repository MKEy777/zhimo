// Run with node tests/performance.mjs. All timings are wall-clock milliseconds.
import { fileURLToPath } from 'node:url'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { serve, settle } from './fixtures.mjs'
import assert from 'node:assert/strict'

const data=fileURLToPath(new URL('../../.runtime/benchmark-'+Date.now(),import.meta.url))
const server=await serve(data)
const browser=await chromium.launch({channel:'chrome',headless:true})
const result={browser:browser.version(),date:new Date().toISOString(),errors:[],timings:{}}
try {
  const page=await browser.newPage({viewport:{width:1440,height:900}})
  page.on('pageerror',error=>result.errors.push(error.message))
  await page.goto(server.url)
  await page.locator('.central [data-block]').first().waitFor()
  result.bundle=await page.locator('script[type=module]').first().getAttribute('src')
  result.revision=(await server.api('library')).revision
  const timings=await page.evaluate(async()=>{
    const q=selector=>document.querySelector(selector)
    const frame=()=>new Promise(resolve=>requestAnimationFrame(resolve))
    async function until(condition) {
      for(let i=0;i<200;i++) {
        if(condition())return
        await frame()
      }
      throw new Error('No result for '+String(condition))
    }
    async function timed(action,condition) {
      const start=performance.now()
      action()
      await until(condition)
      await frame()
      return Math.round(performance.now()-start)
    }
    const chapter=async (title,doc)=>timed(
      ()=>q('.side-step[title="'+title+'"]').click(),
      ()=>q('.central [data-doc="'+doc+'"]') && q('.central .article-head h1')?.textContent===title
    )
    await chapter('价值如何形成','ch02')
    await chapter('从哪里开始看经济','ch01')
    const result={cachedChapter:[],concept:[],find:[]}
    for(let i=0;i<5;i++){
      result.cachedChapter.push(await chapter('价值如何形成','ch02'))
      result.cachedChapter.push(await chapter('从哪里开始看经济','ch01'))
    }
    await chapter('价值如何形成','ch02')
    for(let i=0;i<10;i++){
      result.concept.push(await timed(()=>q('.central .term[data-concept="t02-social-time"]').click(),
        ()=>q('.knowledge-pane .definition')?.textContent))
      q('button[aria-label="关闭侧栏"]').click()
      await until(()=>!q('.knowledge-pane'))
      await frame()
    }
    // Measure from the last input event through debounce, request and rendering.
    q('.central .paper-scroll').dispatchEvent(new KeyboardEvent('keydown',{key:'f',ctrlKey:true,bubbles:true}))
    await until(()=>q('[aria-label="搜索词"]'))
    const input=q('input[aria-label="搜索词"]')
    const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set
    for (const query of ['劳动','时间','价格','价值','商品','货币','交换','社会','商品','价值']){
      result.find.push(await timed(()=>{
        set.call(input,query)
        input.dispatchEvent(new Event('input',{bubbles:true}))
      },()=>[...document.querySelectorAll('.hit mark')].some(mark=>mark.textContent===query)))
    }
    q('button[aria-label="关闭窗口"]').click()
    await until(()=>!q('.modal'))
    return result
  })
  result.timings=timings
  const paper=page.locator('.central .paper-scroll')
  const measured=[]
  for(const step of [890,1020,910,-740,-1030]){
    const prior=(await server.api('state')).progress.ch02?.pos
    const saved=page.waitForResponse(r=>r.url().endsWith('/api/progress/ch02') && r.ok() && r.request().method()==='PUT',
      {timeout:2500})
    await paper.evaluate((el,delta)=>{el.scrollTop+=delta},step)
    const started=performance.now()
    const response=await saved
    const progress=await response.json()
    if(prior)assert.ok(prior.i!==progress.pos.i || prior.offset!==progress.pos.offset)
    measured.push(Math.round(performance.now()-started))
    await settle(page)
  }
  result.timings.autosave=measured
  for(const [name,list] of Object.entries(result.timings)){
    const sorted=list.slice().sort((a,b)=>a-b)
    console.log(name,'ms',list.join('/'),'max',Math.max(...list),'median',sorted[Math.floor(sorted.length/2)])
  }
  console.log(data)
  assert.deepEqual(result.errors,[])
  assert(Math.max(...timings.cachedChapter)<=300)
  assert(Math.max(...timings.concept)<=200)
  assert(Math.max(...timings.find)<=200)
  assert(Math.max(...measured)<=1000)
}finally{
  writeFileSync(join(data,'report.json'),JSON.stringify(result,null,2))
  await browser.close()
  await server.stop()
}
