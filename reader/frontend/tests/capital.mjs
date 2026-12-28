// Cold starts deep inside each volume. Check that lookup does not move the main bookmark.
import {chromium} from 'playwright'
import {fileURLToPath} from 'node:url'
import {join} from 'node:path'
import {writeFileSync} from 'node:fs'
import assert from 'node:assert/strict'
import {serve,settle,position} from './fixtures.mjs'
const data=fileURLToPath(new URL('../../.runtime/capital-'+Date.now(),import.meta.url))
const app=await serve(data)
const browser=await chromium.launch({channel:'chrome',headless:true})
const log={data,started:new Date().toISOString(),samples:[],errors:[]}
try{
  const lib=await app.api('library')
  log.revision=lib.revision
  const senses=Object.values(lib.docs).filter(t=>t.kind==='term' && t.book==='b02')
  log.terms=senses.length
  for(const [doc,i,mode] of [['b02-1',990,'scroll'],['b02-2',2273,'single'],['b02-3',3342,'double']]){
    const [block]=await app.api('documents/'+doc+'/blocks?start='+i+'&limit=1')
    const place={doc,i,offset:20,dy:45,hash:block.hash,version:lib.docs[doc].version}
    await app.api('progress/'+doc,{pos:place},'PUT')
    await app.api('settings',{panel:null,reference:null,lastDoc:doc,left:false,page:mode,tips:true},'PATCH')
    const page=await browser.newPage({viewport:{width:1400,height:850}})
    page.setDefaultTimeout(6000)
    page.on('pageerror',e=>log.errors.push(e.message))
    const loads=[]
    page.on('request',req=>{
      const u=new URL(req.url())
      if(u.origin!==app.url)log.errors.push('external request')
      if(u.pathname.endsWith('/'+doc+'/blocks')) loads.push(+u.searchParams.get('start'))
    })
    await page.goto(app.url)
    log.bundle=await page.locator('script[type=module]').getAttribute('src')
    const paper=page.locator('.central .paper-scroll')
    await paper.locator('[data-doc="'+doc+'"][data-block="'+i+'"]').waitFor({state:'attached'})
    await settle(page)
    const initial=await position(paper,place)
    const before=loads.slice()
    assert.ok(Math.min(...before)>i-175,'unbounded prefix request')
    assert.ok(initial.inView,'missed saved character')
    // Only first mentions are annotated. Find a nearby marked word then cold-open that precise word.
    const nearby=await paper.evaluate((root,i)=>[...root.querySelectorAll('[data-term-ids^="t02-"]')]
      .map(el=>({i:+el.closest('[data-block]').dataset.block,offset:Number(el.dataset.termOffset||0)}))
      .sort((a,b)=>Math.abs(a.i-i)-Math.abs(b.i-i))[0],i)
    if(nearby){
      await page.goto('about:blank')
      Object.assign(place,nearby)
      delete place.hash
      await app.api('progress/'+doc,{pos:place},'PUT')
      await page.goto(app.url)
      await paper.locator('[data-doc="'+doc+'"][data-block="'+nearby.i+'"]').waitFor({state:'attached'})
      await settle(page)
    }
    const target=await paper.evaluate(root=>{
      const rect=root.getBoundingClientRect()
      const nodes=[...root.querySelectorAll('[data-term-ids^="t02-"]')]
      const visible=nodes.find(el=>[...el.getClientRects()].some(b=>b.top>=rect.top && b.bottom<rect.bottom && b.left>rect.left && b.right<=rect.right))
      return visible && {index:nodes.indexOf(visible),id:visible.dataset.termIds,label:visible.innerText}
    })
    const sample={doc,i,mode,initial,before,target,nearby}
    log.samples.push(sample)
    if(target){
      const enter=paper.locator('[data-term-ids^="t02-"]').nth(target.index)
      await enter.click()
      await page.locator('[data-term-card="'+target.id+'"]').waitFor()
      await page.locator('[data-term-source="0"]').click()
      await page.locator('.knowledge-pane .found-text').first().waitFor()
      await page.getByRole('button',{name:'返回查阅',exact:true}).click()
      await page.locator('[data-term-card="'+target.id+'"]').waitFor()
      await page.getByRole('button',{name:'关闭侧栏'}).click()
      await settle(page)
      sample.returned=await position(paper,place)
      const state=await app.api('state')
      assert.equal(state.settings.lastDoc,doc)
      assert.equal(state.progress[target.id]?.mastery,undefined)
    }
    await page.close()
  }
  assert.deepEqual(log.errors,[])
  assert(log.samples.every(s=>s.initial.inView && s.returned?.inView),'saved character or active term missing')
  log.passed=true
}finally{
  writeFileSync(join(data,'result.json'),JSON.stringify(log,null,2))
  console.log(JSON.stringify(log))
  await browser.close()
  await app.stop()
}
