// Validate rendered graph directions and every chapter-review source panel
// against the same local library snapshot. No live personal data is used.
import { chromium } from 'playwright'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import { serve, settle } from './fixtures.mjs'

const data=fileURLToPath(new URL('../../.runtime/knowledge-'+Date.now(),import.meta.url))
const server=await serve(data)
const browser=await chromium.launch({channel:'chrome',headless:true})
const report={started:new Date().toISOString(),reviews:[],errors:[]}
try {
  const lib=await server.api('library')
  report.revision=lib.revision
  const page=await browser.newPage({viewport:{width:1440,height:900},serviceWorkers:'block'})
  page.setDefaultTimeout(7000)
  page.on('pageerror',e=>report.errors.push(e.message))
  await page.route('**/*',route=>{
    const url=new URL(route.request().url())
    if (url.origin!==server.url || url.pathname.startsWith('/api/tutor')) {
      report.errors.push('Unexpected connection '+url.pathname)
      return route.abort()
    }
    return route.continue()
  })
  await page.goto(server.url)
  await page.locator('.central [data-block]').first().waitFor()
  report.bundle=await page.locator('script[type=module]').first().getAttribute('src')
  const button=name=>page.getByRole('button',{name,exact:true})
  await button('知识库').click()
  await button('关系图').click()
  const graph=page.locator('.graph')
  await graph.locator('canvas').first().waitFor()
  const visibleIDs=()=>graph.evaluate(el=>el._cyreg.cy.nodes().map(n=>n.id()))
  const layer1=await visibleIDs()
  await page.getByLabel('关系深度').selectOption('2')
  await settle(page)
  const layer2=await visibleIDs()
  assert(layer2.length>layer1.length && layer1.every(id=>layer2.includes(id)))
  await page.getByLabel('关系深度').selectOption('all')
  await settle(page)
  const conceptIds=lib.rounds[1].groups.flatMap(g=>g.ids)
  const declarations=new Set(),relations=new Set(),books=new Set(),conflicts=new Set()
  for(const id of conceptIds) {
    const doc=lib.docs[id]
    for(const source of doc.upstream) declarations.add(source+'>'+id)
    for(const target of doc.downstream) declarations.add(id+'>'+target)
    for(const rel of [...doc.related,...doc.conflicts])relations.add([id,rel].sort().join('|'))
    for(const rel of doc.conflicts)conflicts.add([id,rel].sort().join('|'))
    for(const book of doc.books)books.add(id+'>'+book)
  }
  const edges=await graph.evaluate(el=>el._cyreg.cy.edges().map(e=>({
    a:e.source().id(),b:e.target().id(),forward:e.style('target-arrow-shape')==='triangle',
    backward:e.style('source-arrow-shape')==='triangle',style:e.style('line-style'),
  })))
  const actual=new Set(),dashed=new Set(),pairs=new Set(),dotted=new Set()
  for(const edge of edges){
    const {a,b}=edge
    if(edge.forward)actual.add(a+'>'+b)
    if(edge.backward)actual.add(b+'>'+a)
    const key=[a,b].sort().join('|')
    if(edge.style==='dashed')dashed.add(key)
    if(edge.style==='dotted')dotted.add(a+'>'+b)
    else pairs.add(key)
  }
  assert.deepEqual(actual,declarations)
  assert.deepEqual(pairs,relations)
  assert.deepEqual(dotted,books)
  assert.deepEqual(dashed,conflicts)
  const all=await visibleIDs()
  assert.equal(all.length,76)
  report.graph={nodes:all.length,layer1:layer1.length,layer2:layer2.length,
    edges:edges.length,arrows:actual.size,bookEdges:dotted.size,conflictEdges:dashed.size}
  await page.getByRole('checkbox',{name:'著作'}).uncheck()
  await settle(page)
  assert.deepEqual(new Set(await visibleIDs()),new Set(conceptIds))
  await page.getByLabel('图谱掌握程度').selectOption('已经掌握')
  await settle(page)
  assert.equal((await visibleIDs()).length,1) // Unrated neighbors hidden; center retained.
  await page.keyboard.press('Escape')
  const chapters=lib.rounds[0].groups.flatMap(g=>g.ids).filter(id=>lib.docs[id].questions?.length)
  for(const id of chapters) {
    const doc=lib.docs[id]
    await page.locator('.side-step[title="'+doc.title+'"]').click()
    const footer=page.locator('.central [data-end="'+id+'"]')
    await footer.locator('summary').click()
    const actions=footer.getByRole('button',{name:'查看依据',exact:true})
    assert.equal(await actions.count(),doc.questions.length)
    for(let i=0;i<doc.questions.length;i++) {
      const expectedId=id==='ch13'?'ch'+String(i+1).padStart(2,'0'):id
      const expected=lib.docs[expectedId]
      const link=actions.nth(i)
      await link.click()
      const panel=page.locator('.dialog-summary')
      const section=panel.locator('section').filter({has:page.getByRole('heading',{name:'本篇概念'})})
      assert.equal(await panel.locator('.pane-content h2').innerText(),expected.title)
      assert.deepEqual(await section.locator('.chip').allTextContents(),expected.concepts.map(c=>lib.docs[c].title))
      const claimCount=await panel.locator('.claim').count()
      assert(claimCount>0)
      await page.keyboard.press('Escape')
      await panel.waitFor({state:'detached'})
      await settle(page)
      assert(await link.evaluate(el=>el===document.activeElement))
      report.reviews.push({doc:id,question:i+1,evidence:expectedId,concepts:expected.concepts.length,claims:claimCount})
    }
  }
  assert.equal(report.reviews.length,36)
  assert.deepEqual(report.errors,[])
  report.passed=true
  console.log('Verified',report.bundle,report.graph,'reviews',report.reviews.length,data)
} finally {
  writeFileSync(join(data,'report.json'),JSON.stringify(report,null,2))
  await browser.close()
  await server.stop()
}
