// Exercise the Windows entry point without launching a visible personal tab.
// Only these child processes use the disposable LOCALAPPDATA and test browser.
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { mkdirSync, writeFileSync, readdirSync, readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { chromium } from 'playwright'

const root = fileURLToPath(new URL('../../../',import.meta.url))
const folder = join(root,'reader','.runtime','launch-'+Date.now())
mkdirSync(folder,{recursive:true})
const exe = join(root,'.venv','Scripts','pythonw.exe')
const bridge = join(folder,'test-browser.pyw')
writeFileSync(bridge,[
  'from pathlib import Path',
  'from uuid import uuid4',
  'import sys',
  'target=Path(__file__).with_name(str(uuid4())+".url.txt")',
  'staging=target.with_suffix(".tmp")',
  'staging.write_text(sys.argv[1], encoding="ascii")',
  'staging.replace(target)',
].join('\n'))
const quoted = path => '"'+path.replaceAll('\\','/')+'"'
const env = {...process.env, LOCALAPPDATA:folder, BROWSER:quoted(exe)+' '+quoted(bridge)+' %s'}
const browser=await chromium.launch({channel:'chrome',headless:true})
const report={urls:[], errors:[]}
let current
function launch() {
  const child=spawn('cmd.exe',['/d','/c','启动旧书库.cmd'],{cwd:root,env,windowsHide:true,stdio:'ignore'})
  child.on('exit',code=>{if (code) report.errors.push('entry script exit '+code)})
}
async function start(n) {
  const page=await browser.newPage({viewport:{width:1440,height:900}})
  page.on('pageerror',e=>report.errors.push(e.message))
  const start=performance.now()
  const previous=readdirSync(folder)
  for(let i=0;i<n;i++) launch()
  const opened=()=>readdirSync(folder).filter(f=>f.endsWith('.url.txt') && !previous.includes(f))
  for(let i=0;i<350 && opened().length===0;i++) await delay(40)
  const url=readFileSync(join(folder,opened()[0]),'utf8')
  assert.match(url,/^http:\/\/127\.0\.0\.1:87(?:69|7[0-8])\/$/)
  await page.goto(url)
  await page.locator('.central .paragraph').first().waitFor()
  const elapsed=Math.round(performance.now()-start)
  const token=await page.locator('meta[name=zhimo-token]').getAttribute('content')
  const api=async (route,body)=>{
    const response=await fetch(url+'api/'+route,{method:body?'POST':'GET',body:JSON.stringify(body),
      headers:{'X-Zhimo':token,'Content-Type':'application/json'}})
    if(!response.ok)throw new Error('Reader API '+response.status)
    return response.json()
  }
  const diag=await api('diagnostics')
  assert.equal(diag.folder,join(folder,'Zhimo'))
  current={api,url,page}
  for(let i=0;i<140 && opened().length<n;i++) await delay(40)
  const urls=opened().map(f=>readFileSync(join(folder,f),'utf8'))
  assert.deepEqual(urls,Array(n).fill(url))
  report.urls.push(...urls)
  return {page,api,elapsed}
}
async function stop(){
  if(!current)return
  const {api,url,page}=current
  await page.close()
  await api('quit',{})
  for(let i=0;i<100;i++){
    if(!await fetch(url+'api/health').then(r=>r.ok,()=>false)){current=null;return}
    await delay(70)
  }
  throw Error('Server still listening')
}
try {
  const cold=await start(2)
  report.coldMs=cold.elapsed
  assert.match(await cold.page.title(), /^知墨 Reader/)
  report.bundle=await cold.page.locator('script[type=module]').first().getAttribute('src')
  report.browser=browser.version()
  report.first=await cold.page.locator('.central h1').first().textContent()
  assert.equal(report.first,'如何读这份精华')
  const on=await cold.api('state')
  assert.equal(on.notes.length,0)
  await cold.page.locator('.side-step[title="资本在计量什么"]').click()
  const paper=cold.page.locator('.central .paper-scroll')
  await paper.locator('[data-doc=ch04]').first().waitFor()
  await paper.evaluate(el=>{el.scrollTop=1620})
  await delay(800)
  const saved=(await cold.api('state')).progress.ch04.pos
  await stop()
  const warm=await start(1)
  report.warmMs=warm.elapsed
  assert.equal(await warm.page.locator('script[type=module]').first().getAttribute('src'), report.bundle)
  const active=warm.page.locator('.central [data-block="'+saved.i+'"][data-doc=ch04]')
  const bounds=await active.boundingBox()
  assert(bounds && bounds.y<180 && bounds.y+bounds.height>110)
  const firstPosition=(await warm.api('state')).progress.ch04.pos
  assert.equal(saved.hash,firstPosition.hash)
  report.recovered={doc:saved.doc, index:saved.i,offset:saved.offset}
  assert(report.coldMs<=5000,'Entry point took longer than five seconds to render')
  const logs=readFileSync(join(folder,'Zhimo','reader.log'),'utf8')
  report.launches=(logs.match(/INFO 知墨 http:/g)||[]).length
  assert.equal(report.launches,2)
  assert.deepEqual(report.errors,[])
  console.log(folder,report)
}finally{
  writeFileSync(join(folder,'report.json'),JSON.stringify(report,null,2))
  await stop()
  await browser.close()
}
