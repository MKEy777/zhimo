import { createServer } from 'node:http'
import { once } from 'node:events'
import { test, expect } from './fixtures.mjs'

const frame=(text,reason=null,usage)=>'data: '+JSON.stringify({
  choices:[{delta:{content:text},finish_reason:reason}],usage,
})+'\n\n'

test('本机兼容接口中断、停止和手动重试保留材料选择与原文核验',async({page,read,server})=>{
  const calls=[]
  let disconnected=false
  const model=createServer(async(req,res)=>{
    const parts=[]
    for await (const part of req) parts.push(part)
    const body=JSON.parse(Buffer.concat(parts).toString('utf8'))
    const data=JSON.parse(body.messages[1].content)
    calls.push({url:req.url,model:body.model,data})
    res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store'})
    if(calls.length===1) res.end(frame('中断前的回答'))
    else if(calls.length===2) {
      res.once('close',()=>{disconnected=true})
      res.write(frame('我现在可以停止'))
    } else {
      const source=data.资料.find(item=>item.类型==='书中证据' && item.内容.includes('社会必要劳动时间'))
      if (!source) return res.end(frame('没有原文','stop'))
      const ref=source.编号
      res.write(frame('**AI 推论** 这是模型解释。核对原文 [['+ref+'|社会必要'))
      res.end(frame('劳动时间]]，[['+ref+'|这句原书里没有]]。','stop',
        {prompt_tokens:47,completion_tokens:19,total_tokens:66})+'data: [DONE]\n\n')
    }
  }).listen(0,'127.0.0.1')
  await once(model,'listening')
  try {
    const base='http://127.0.0.1:'+model.address().port+'/v1'
    await server.api('tutor/settings',{base_url:base,model:'local-test-model',allow_learning:true},'PUT')
    for(const secret of [false,true]){
      await server.api('notes/n'+Number(secret),{
        kind:'note',title:secret?'私密记录':'未选资料',private:secret,text:secret?'此段私密':'不应被发送',doc:'ch02',
      },'PUT')
    }
    await read.open('ch02')
    await read.button('导师').click()
    await expect(page.locator('.tutor-empty .tutor-chip')).toHaveCount(8)
    await page.getByLabel('阅读问题').fill('什么是社会必要劳动时间？')
    await read.button('预览资料').click()
    const preview=page.locator('.tutor-review')
    await expect(preview).toBeVisible({timeout:50000})
    await expect(preview).not.toContainText('此段私密')
    const removed=preview.locator('.tutor-material').filter({hasText:'未选资料'})
    await removed.locator('input').uncheck()
    expect(calls).toHaveLength(0)
    await read.button('发送问题').click()
    await expect(page.locator('.tutor-answer-text')).toContainText('中断前的回答')
    await expect(page.locator('.tutor-answer .tutor-error')).toContainText('提前结束')
    await read.button('重试').click()
    await expect(page.locator('.tutor-answer-text')).toContainText('我现在可以停止')
    await read.button('停止').click()
    await expect(page.locator('.tutor-answer')).toContainText('已停止生成')
    await expect.poll(()=>disconnected).toBe(true)
    await read.button('重试').click()
    await expect(page.locator('.tutor-source-quote')).toHaveText('社会必要劳动时间')
    await expect(page.locator('.tutor-answer-text')).toContainText('引文待核对')
    await expect(page.locator('.tutor-answer-text')).not.toContainText('这句原书里没有')
    await expect(page.locator('.tutor-usage')).toContainText('合计 66')
    expect(calls).toHaveLength(3)
    expect(calls[1]).toEqual(calls[0])
    expect(calls[2]).toEqual(calls[0])
    expect(JSON.stringify(calls)).not.toMatch(/私密记录|此段私密|未选资料|不应被发送/)
    expect(calls[0]).toMatchObject({url:'/v1/chat/completions',model:'local-test-model'})
    await expect.poll(async()=> (await server.api('conversations'))[0]?.messages?.[1]?.status).toBe('done')
    await page.locator('.tutor-source-link').click()
    await expect(page.locator('.knowledge-pane .found-text').first()).toBeInViewport()
    await read.button('关闭侧栏').click()
    await read.button('导师').click()
    await expect(page.locator('.tutor-source-quote')).toHaveText('社会必要劳动时间')
    await read.button('对话历史').click()
    await page.getByRole('button',{name:/删除对话/}).click()
    await page.locator('.tutor-delete-confirm').click()
    await expect(page.locator('.tutor-history')).toContainText('暂无对话')
  } finally {
    model.closeAllConnections()
    model.close()
  }
})
