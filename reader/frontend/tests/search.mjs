// Real local QMD integration. This is separate from the offline, deterministic suite.
import { chromium } from 'playwright'
import { fileURLToPath } from 'node:url'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { serve, settle } from './fixtures.mjs'

const data=fileURLToPath(new URL('../../.runtime/qmd-'+Date.now(),import.meta.url))
const app=await serve(data)
const browser=await chromium.launch({channel:'chrome',headless:true})
const cases=[
  ['社会必要劳动时间','社會必要勞動時間','ch02','商品二因素与价值','b02-1','社会必要劳动时间'],
  ['工资为什么跟不上生产率','工資為什麼跟不上生產率','ch12','恩格斯停顿','b09','劳动生产率增速'],
  ['土地财政实质是房地产财政','土地財政實質是房地產財政','ch10','土地财政与土地金融','b07','土地财政'],
]
const log={queries:[],errors:[],date:new Date().toISOString()}
try{
  const page=await browser.newPage({viewport:{width:1440,height:900}})
  page.setDefaultTimeout(8000)
  page.on('pageerror',error=>log.errors.push(error.message))
  await page.goto(app.url)
  await page.locator('.central [data-block]').first().waitFor()
  log.bundle=await page.locator('script[type=module]').first().getAttribute('src')
  const diagnostics=await app.api('diagnostics')
  assert.ok(diagnostics.qmd)
  const button=name=>page.getByRole('button',{name,exact:true})
  const term=page.getByLabel('搜索词')
  await page.keyboard.press('Control+k')
  const search=()=>page.waitForResponse(r=>r.url().endsWith('/api/search') && r.status()===200,{timeout:60000})
  for (const [simple,traditional,chapter,concept,book,phrase] of cases){
    for (const query of [simple,traditional]){
      await term.fill(query)
      const response=search()
      const start=performance.now()
      await term.press('Enter')
      const payload=await (await response).json()
      const ms=Math.round(performance.now()-start)
      const leading=payload.hits.filter(x=>x.kind!=='term').slice(0,3)
      if (simple==='社会必要劳动时间') assert.equal(payload.hits[0].doc,'t02-social-time')
      const entry={query,mode:payload.mode,ms,hits:payload.hits.slice(0,4).map(({doc,title,kind,i,line})=>({doc,title,kind,i,line}))}
      log.queries.push(entry)
      console.log(query,ms,payload.mode,leading.map(x=>x.title).join(' / '))
      assert.equal(payload.mode,'hybrid')
      assert.equal(leading[0].doc,chapter)
      assert.equal(leading[1].title,concept)
      assert.equal(leading[2].doc,book)
      assert(leading[2].text.includes(phrase))
      const result=page.locator('.hit[data-source="'+book+'"][data-start="'+leading[2].i+'"]').first()
      assert.equal(await result.locator('strong').innerText(),leading[2].title)
      await result.locator('button').first().click()
      const src=page.locator('.knowledge-pane [data-doc="'+book+'"][data-block="'+leading[2].i+'"]')
      await src.waitFor({state:'attached'}).catch(async error=>{
        console.error(await page.locator('.knowledge-pane').innerText().then(s=>s.slice(0,400)))
        await page.screenshot({path:join(data,'preview.png')})
        throw error
      })
      await settle(page)
      assert((await src.innerText()).includes(phrase))
      const mark=src.locator('.found-text').first()
      assert(await mark.evaluate(el=>{
        const frame=el.closest('.paper-scroll').getBoundingClientRect()
        const r=el.getBoundingClientRect()
        return r.bottom>frame.top && r.top<frame.bottom
      }))
      await button('返回查阅').click()
      assert.equal(await term.inputValue(),query)
    }
  }
  await term.fill('读本与原著如何区分资本积累和收入分配的关系')
  await term.press('Enter')
  await button('取消').click()
  await term.fill('资本')
  await button('精确查找').click()
  await page.locator('.hit').first().waitFor()
  log.cancelAndSearch=true
  await term.fill('')
  await page.locator('.hit').first().waitFor({state:'detached'})
  assert.deepEqual(log.errors,[])
  log.passed=true
  console.log('Passed',data)
}finally{
  writeFileSync(join(data,'report.json'),JSON.stringify(log,null,2))
  await browser.close()
  await app.stop()
}
