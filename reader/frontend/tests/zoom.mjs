// Real Chrome page zoom, with a temporary profile. Browser preferences in the
// user's normal profile are never opened or changed.
import { chromium } from 'playwright'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { serve, settle } from './fixtures.mjs'

const data=fileURLToPath(new URL('../../.runtime/zoom-'+Date.now(),import.meta.url))
const app=await serve(data)
const profile=await chromium.launchPersistentContext('',{
  channel:'chrome',headless:true,viewport:null,locale:'en-US',serviceWorkers:'block',
  args:['--window-size=1920,1080','--disable-sync','--disable-background-networking',
        '--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
})
const report={started:new Date().toISOString(),cases:[],errors:[]}
try {
  const settings=profile.pages()[0]
  settings.setDefaultTimeout(10000)
  await settings.goto('chrome://settings/appearance')
  const menus=settings.locator('settings-appearance-page select')
  await menus.first().waitFor({state:'attached'})
  const index=await menus.evaluateAll(nodes=>nodes.findIndex(s=>['100%','125%','150%'].every(x=>[...s.options].some(o=>o.label===x))))
  assert(index>=0)
  const zoom=menus.nth(index)
  await app.api('settings',{page:'double',lastDoc:'b02-1',left:true},'PATCH')
  for (const percent of [100,110,125,150,175,200]) {
    await zoom.selectOption({label:percent+'%'})
    await app.api('progress/b02-1',{pos:{doc:'b02-1',i:1530,dy:0}},'PUT')
    const page=await profile.newPage()
    page.setDefaultTimeout(8500)
    page.on('pageerror',e=>report.errors.push(e.message))
    await page.goto(app.url)
    await page.waitForFunction(z=>Math.abs(devicePixelRatio-z/100)<0.01,percent)
    report.bundle=await page.locator('script[type=module]').first().getAttribute('src')
    const paper=page.locator('.central .paper-scroll')
    await paper.locator('[data-block="1530"]').waitFor({state:'attached'})
    await settle(page)
    const state=await paper.evaluate(el=>{
      const box=el.getBoundingClientRect()
      const strip=el.querySelector('.paper-strip')
      const gap=parseFloat(getComputedStyle(strip).columnGap)
      return {
        dpr:devicePixelRatio,width:box.width,height:box.height,gap,
        spreads:Math.ceil((strip.scrollWidth+gap-1)/(box.width+gap)),
        columns:getComputedStyle(strip).columnCount
      }
    })
    const item={percent,...state,blank:[],maxDrift:0,worstClipPx:0}
    report.cases.push(item)
    const track=new Map()
    const turn=page.getByRole('button',{name:'下一页',exact:true})
    for (let i=0;i<state.spreads;i++) {
      const frame=await paper.evaluate(el=>{
        const view=el.getBoundingClientRect()
        const visible=[...el.querySelectorAll('[data-block]')].some(block=>
          [...block.getClientRects()].some(r=>r.right>view.left+1 && r.left<view.right-1))
        const sample=el.querySelector('[data-block="1557"] .block-content')
        const clipped=[]
        if (sample && [...sample.getClientRects()].some(r=>r.right>view.left && r.left<view.right)){
          const walker=document.createTreeWalker(sample,NodeFilter.SHOW_TEXT)
          let offset=0
          while (walker.nextNode()){
            const node=walker.currentNode
            for(let j=0;j<node.length;j++){
              if(!node.data[j].trim())continue
              const r=new Range()
              r.setStart(node,j)
              r.setEnd(node,j+1)
              const b=r.getBoundingClientRect()
              if(b.width<1 || b.height<1) continue
              const width=Math.max(0,Math.min(b.right,view.right)-Math.max(b.left,view.left))
              clipped.push([offset+j,b.width-width])
            }
            offset+=node.length
          }
        }
        return {visible,clipped,x:el.scrollLeft,label:document.querySelector('.central .page-tools span').textContent}
      })
      if(!frame.visible)item.blank.push(i+1)
      for(const [offset,lost] of frame.clipped) track.set(offset,Math.min(lost,track.get(offset)??Infinity))
      item.maxDrift=Math.max(item.maxDrift,Math.abs(frame.x-i*(state.width+state.gap)))
      assert.equal(frame.label,'本段 '+(i+1)+' / '+state.spreads)
      await turn.click()
      await settle(page)
    }
    item.measuredGlyphs=track.size
    item.worstClipPx=Math.max(...track.values())
    assert(item.measuredGlyphs>20)
    await paper.locator('[data-block="1560"]').waitFor({state:'attached'})
    await page.getByRole('button',{name:'上一页',exact:true}).click()
    await paper.locator('[data-block="1559"]').waitFor({state:'attached'})
    await settle(page)
    item.returnedTo=await page.locator('.central .page-tools span').textContent()
    console.log(item)
    await page.close()
    assert.equal(item.returnedTo,'本段 '+state.spreads+' / '+state.spreads)
    assert.equal(item.blank.length,0)
    assert(item.worstClipPx<1.25,'A character was clipped by more than one CSS pixel')
    assert(item.maxDrift<1.25)
  }
  assert.deepEqual(report.errors,[])
  report.passed=true
  console.log('Passed',data)
} finally {
  writeFileSync(join(data,'report.json'),JSON.stringify(report,null,2))
  await profile.close()
  await app.stop()
}
