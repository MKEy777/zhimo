// Optional Windows integration. Uses the existing local QMD model through a
// temporary loopback adapter. No model downloads or real account keys.
import {pathToFileURL,fileURLToPath} from 'node:url'
import {join} from 'node:path'
import {homedir} from 'node:os'
import {once} from 'node:events'
import {createServer} from 'node:http'
import {randomUUID} from 'node:crypto'
import {mkdirSync,writeFileSync} from 'node:fs'
import assert from 'node:assert/strict'
import {chromium} from 'playwright'
import {serve} from './fixtures.mjs'
const {getLlama,LlamaChatSession}=await import(pathToFileURL(join(process.env.APPDATA,'npm/node_modules/@tobilu/qmd/node_modules/node-llama-cpp/dist/index.js')).href)
const dir=fileURLToPath(new URL('../../.runtime/inference-'+Date.now(),import.meta.url))
mkdirSync(dir,{recursive:true})
const modelId='qmd-query-expansion-1.7B-q4_k_m'
const llama=await getLlama({build:'never'})
const model=await llama.loadModel({modelPath:join(homedir(),'.cache/qmd/models/hf_tobil_'+modelId+'.gguf')})
const runId=randomUUID()
const key='only-synthetic-'+randomUUID()
const report={modelId,gpu:llama.gpu,requests:[],errors:[],time:new Date().toISOString()}
const adapter=createServer(async(req,res)=>{
  if(req.url!=='/'+runId+'/chat/completions' || req.headers.authorization!=='Bearer '+key) {
    res.writeHead(401).end()
    return
  }
  const parts=[]
  for await(const chunk of req)parts.push(chunk)
  const body=Buffer.concat(parts).toString('utf8')
  const payload=JSON.parse(body)
  const log={model:payload.model,stream:payload.stream,verifiedAuthentication:true,privateExcluded:!body.includes('NEVER_SHARE'),removedExcluded:!body.includes('SKIP_PUBLIC')}
  report.requests.push(log)
  let context
  try{
    const system=payload.messages.find(m=>m.role==='system')?.content
    const question=payload.messages.at(-1).content
    if(payload.stream)res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-store'})
    context=await model.createContext({contextSize:8192})
    const session=new LlamaChatSession({contextSequence:context.getSequence(),systemPrompt:system})
    const emit=value=>res.write('data: '+JSON.stringify(value)+'\n\n')
    const answer=await session.prompt(question+' /no_think',{
      temperature:0,maxTokens:payload.stream?384:24,
      onTextChunk(text){
        if(payload.stream)emit({choices:[{delta:{content:text}}]})
      }
    })
    log.chars=answer.length
    if(payload.stream){
      emit({choices:[{finish_reason:'stop',delta:{}}]})
      res.end('data: [DONE]\n\n')
    }else res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({choices:[{message:{role:'assistant',content:answer}}]}))
  }catch(e){console.error(e.message);res.end()}finally{await context?.dispose()}
})
adapter.listen(0,'127.0.0.1')
await once(adapter,'listening')
const base='http://127.0.0.1:'+adapter.address().port+'/'+runId
const server=await serve(join(dir,'data'))
const browser=await chromium.launch({channel:'chrome',headless:true})
try{
 const page=await browser.newPage({viewport:{width:1430,height:940}})
 page.setDefaultTimeout(15000)
 const button=name=>page.getByRole('button',{name,exact:true})
 page.on('pageerror',e=>report.errors.push(e.message))
 page.on('request',r=>{if(new URL(r.url()).origin!==server.url)report.errors.push('browser made external request')})
 await server.api('settings',{lastDoc:'ch02',rightWidth:485},'PATCH')
 await server.api('notes/secret',{doc:'ch02',kind:'note',text:'NEVER_SHARE 社会必要劳动时间',private:true},'PUT')
 await server.api('notes/public',{doc:'ch02',kind:'note',text:'SKIP_PUBLIC 社会必要劳动时间',private:false},'PUT')
 await page.goto(server.url)
 report.bundle=await page.locator('script[type=module]').first().getAttribute('src')
 await button('设置').click()
 await button('导师模型').click()
 const form=page.getByRole('form',{name:'导师设置'})
 await form.locator('input').nth(0).fill(base)
 await form.locator('input').nth(1).fill(modelId)
 await form.locator('input[type=password]').fill(key)
 await button('保存设置').click()
 await page.getByText('导师设置已保存。').waitFor()
 assert.equal((await server.api('tutor/settings')).has_key,true)
 assert(!JSON.stringify(await server.api('export/json')).includes(key))
 await button('测试连接').click()
 await page.getByText('连接成功。').waitFor({timeout:30000})
 await button('关闭窗口').click()
 await button('导师').click()
 const field=page.getByRole('textbox',{name:'阅读问题'})
 await field.fill('社会必要劳动时间指什么？请用一句话概括，并在句末注明资料编号。')
 await button('预览资料').click()
 await page.locator('.tutor-review').waitFor({timeout:98000})
 const view=await page.locator('.tutor-review').innerText()
 assert(!view.includes('NEVER_SHARE'))
 assert.equal(report.requests.length,1)
 const publicNote=page.locator('.tutor-material').filter({hasText:'SKIP_PUBLIC'})
 await publicNote.locator('input[type=checkbox]').uncheck()
 report.materials=await page.locator('.tutor-material-label').allTextContents()
 const choices=page.locator('.tutor-material')
 let kept=false
 for (const row of await choices.all()) {
   const text=await row.textContent()
   if (!kept && text.includes('资本论 · 第一卷') && text.includes('社会必要劳动时间')) {
     kept=true
     continue
   }
   await row.locator('input').uncheck()
 }
 assert(kept,'original source must be available')
 await page.screenshot({path:join(dir,'ai-preview.png')})
 await button('发送问题').click()
 await page.locator('.tutor-answer-text').waitFor({timeout:98000})
 await button('停止').waitFor({state:'hidden',timeout:98000})
 report.answer=await page.locator('.tutor-answer-text').last().innerText()
 report.references=await page.locator('.tutor-source').allInnerTexts()
 report.problems=await page.locator('.tutor-error').allInnerTexts()
 await page.screenshot({path:join(dir,'ai-answer.png')})
 assert.equal(report.requests.length,2)
 assert(report.requests.every(r=>r.privateExcluded && r.removedExcluded))
 assert(report.answer.length>5 && !report.answer.includes('"资料":') && /社会|平均|必要/.test(report.answer))
 assert(report.references.length>0,'Expected a link to the selected evidence')
 assert.equal(report.problems.length,0)
 assert.equal(report.errors.length,0)
 for (let attempt=0;attempt<35;attempt++) {
   if ((await server.api('conversations'))[0]?.messages?.at(-1)?.status==='done') break
   await page.waitForTimeout(100)
 }
 const threads=await server.api('conversations')
 assert.equal(threads[0].messages.at(-1).status,'done')
 report.persisted=true
 if(report.references.length){
   await page.locator('.tutor-source-link').first().click()
   await page.locator('.knowledge-pane [data-block],.concept-preview').first().waitFor({state:'attached'})
   report.returned=await page.locator('.pane-head strong').innerText()
 }
 await page.reload()
 await page.locator('.central [data-doc=ch02]').first().waitFor({state:'attached'})
 if(!await page.locator('.tutor-panel').count())await button('导师').click()
 await page.locator('.tutor-answer-text').waitFor()
 report.historyRestored=report.answer===await page.locator('.tutor-answer-text').last().innerText()
 assert(report.historyRestored)
} catch(e) {report.errors.push(e.message.slice(0,400)); throw e}
finally {
 try{
   const saved=await server.api('tutor/settings',{base_url:base,remove_key:true},'PUT')
   report.syntheticKeyRemoved=saved.has_key===false && !(await server.api('tutor/settings')).has_key
   assert.ok(report.syntheticKeyRemoved)
 }finally{
   writeFileSync(join(dir,'ai-run.json'),JSON.stringify(report,null,2))
   console.log(dir, JSON.stringify(report))
   await browser.close()
   await server.stop()
   adapter.closeAllConnections()
   adapter.close()
   await model.dispose()
   await llama.dispose()
 }
}
