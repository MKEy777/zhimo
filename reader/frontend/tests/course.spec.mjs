import { readFile } from 'node:fs/promises'
import { test, expect, settle } from './fixtures.mjs'

const ids = r => r.groups.flatMap(g=>g.ids)

test('顺序打开第一轮全部单元和 66 张概念卡，十三章的依据分别返回对应章节',async({page,server,read})=>{
  test.setTimeout(120000)
  await read.open()
  const library=await server.api('library')
  const links=read.paper.locator('[data-doc=ch00] ol a')
  await expect(links).toHaveCount(13)
  const chapters=Array.from({length:13},(_,i)=>'ch'+String(i+1).padStart(2,'0'))
  expect(await links.evaluateAll(nodes=>nodes.map(n=>n.hash))).toEqual(chapters.map(id=>'#doc-'+id))
  await links.nth(3).click()
  await read.loaded('ch04')
  await expect(read.paper.locator('.article-head h1').first()).toHaveText(library.docs.ch04.title)
  for (const n of [0,1]) {
    if (n) {
      await page.locator('.round-choice>button').click()
      await page.locator('.round-dropdown button').nth(n).click()
    }
    const steps=page.locator('.side-nav .side-step')
    const order=n===1?chapters.flatMap(id=>library.docs[id].concepts || []):ids(library.rounds[n])
    await expect(steps).toHaveCount(n?66:21)
    for(const [index,id] of order.entries()) {
      const doc=library.docs[id]
      await steps.nth(index).click()
      await expect(steps.nth(index)).toHaveAttribute('aria-current','page')
      await expect(read.paper.locator('.article-head h1').first()).toHaveText(doc.title)
      const first=read.paper.locator('[data-doc="'+id+'"] .block-content').first()
      await expect(first).not.toHaveText('')
      if (doc.kind==='chapter' && doc.number) {
        const footer=page.locator('[data-end="'+id+'"]')
        await footer.locator('summary').click()
        await expect(footer.locator('.recap-text')).toContainText('本章要点')
        await expect(footer.locator('textarea')).toHaveCount(id==='ch13'?12:2)
        if(id==='ch13') {
          for (let i=0;i<12;i++) {
            await footer.getByText('查看依据',{exact:true}).nth(i).click()
            await expect(page.locator('.dialog-summary .pane-content h2')).toHaveText(library.docs[chapters[i]].title)
            await expect(page.locator('.dialog-summary .claim').first()).toBeAttached()
            await read.button('关闭窗口').click()
          }
        }
      }
    }
  }
})

test('书库中的十本导读、单书笔记、十二卷册和外文参考均能打开',async({page,server,read})=>{
  test.setTimeout(90000)
  await read.open()
  const {books,docs}=await server.api('library')
  for(const [index,book] of books.entries()){
    const details=async()=>{
      await read.button('书库').click()
      await page.locator('.book-grid .cover').nth(index).click()
      await expect(page.locator('.book-details h2')).toHaveText(book.title)
    }
    if (!book.ref) {
      await details()
      await expect(page.locator('.book-details>p')).toHaveText(book.hint)
      await expect(page.locator('.book-details .claim').first()).toBeAttached()
      await expect(page.locator('.book-details .lookup-section .chip').first()).toBeAttached()
      await expect(page.locator('.book-details').getByText('跨书对照')).toBeVisible()
      await read.button('单书笔记').and(page.locator('.book-details button')).click()
      await expect(read.paper.locator('.article-head h1').first()).toHaveText(docs[book.note].title)
      await expect(read.paper.locator('[data-doc="'+book.note+'"]').first()).not.toHaveText('')
    }
    for(const [n,id] of book.docs.entries()) {
      await details()
      await expect(page.locator('.book-details .contents').nth(n).locator('button').first()).toBeAttached()
      await page.locator('.book-details button.primary').nth(n).click()
      await expect(read.paper.locator('.article-head h1').first()).toHaveText(docs[id].title)
      await expect(read.paper.locator('[data-doc="'+id+'"] .block-content').first()).not.toHaveText('')
    }
  }
})

test('八道分析题逐题写作、修订、重开、筛选导出和私密笔记对照',async({page,read,server})=>{
  await read.open('essay1')
  const {docs,rounds}=await server.api('library')
  const order=ids(rounds[3])
  const open=async(id)=>{
    await page.locator('.side-step[title="'+docs[id].title+'"]').click()
    await read.loaded(id)
    return page.locator('[data-end="'+id+'"] .answer')
  }
  for (const id of order){
    const row=await open(id)
    await row.getByText('查看依据').click()
    await expect(page.locator('.dialog-summary .claim')).toHaveCount(3)
    await expect(page.locator('.dialog-summary .pane-content')).toContainText(docs[id].challenge)
    await read.button('关闭窗口').click()
    await row.getByText('插入写作提纲').click()
    await expect(row.locator('textarea')).toHaveValue(/反方观点与回应/)
    await row.locator('textarea').fill(id+' 的初稿')
    await row.locator('textarea').blur()
    await expect(row.getByText('已保存',{exact:true})).toBeVisible()
  }
  for(const id of order) {
    const row=await open(id)
    await expect(row.locator('textarea')).toHaveValue(id+' 的初稿')
    await row.locator('textarea').fill('**结论** '+id+' 的修订稿')
    if(id==='essay4') await row.locator('input[type=checkbox]').check()
    await row.getByText('预览',{exact:true}).click()
    await expect(row.locator('.markdown strong')).toHaveText('结论')
    await expect(row.getByText('已保存',{exact:true})).toBeVisible()
  }
  await page.reload()
  await read.loaded('essay8')
  const notes=async()=>page.locator('.app-header nav').getByText('笔记').click()
  await notes()
  const download=async()=>{
    const promise=page.waitForEvent('download')
    await read.button('导出 Markdown').click()
    const file=await promise
    return readFile(await file.path(),'utf8')
  }
  const md=await download()
  expect(md).not.toContain('初稿')
  for(const id of order) {
    expect(md).toContain(docs[id].title)
    expect(md).toContain('**结论** '+id+' 的修订稿')
  }
  await page.getByLabel('笔记来源').selectOption('essay4')
  await expect(page.locator('.dialog-notes')).toContainText('包含私密笔记')
  const one=await download()
  expect(one).toContain('essay4 的修订稿')
  expect(one).toContain('独立分析 · 私密')
  expect(one).not.toContain('essay5')
  await read.button('与正文对照').click()
  await expect(page.locator('.split-view .markdown strong')).toHaveText('结论')
  await expect(read.paper.locator('[data-part=essay8] h1')).toHaveText(docs.essay8.title)
  await expect.poll(async()=> (await server.api('state')).settings.compareNote).toBe('reply-essay4-0')
  await page.reload()
  await expect(page.locator('.split-view .markdown')).toContainText('essay4 的修订稿')
  await read.button('返回查阅').click()
  await read.button('个人笔记').click()
  await page.getByPlaceholder('搜索个人笔记、摘录、标签').fill('essay6')
  await page.locator('.split-view .link-list button').click()
  await expect(page.locator('.split-view .markdown')).toContainText('essay6 的修订稿')
  await settle(page)
})

test('本机复习建议优先疑问和重读，每次最多三项，支持稍后和关闭',async({page,server,read})=>{
  const notes=[{doc:'ch06',text:'问题一'}, {doc:'ch07',text:'已处理',tags:['已解决']}]
  for(const [n,note] of notes.entries()) await server.api('notes/q'+n,{...note,kind:'question'},'PUT')
  await server.api('progress/ch05',{reread:true},'PUT')
  await server.api('progress/ch01',{mastery:'尚有疑问'},'PUT')
  for (const id of ['ch03','ch04']) await server.api('reviews/'+id,{stage:0,enabled:true,due:Date.now()-120000},'PUT')
  await read.open('ch02')
  const suggested=page.locator('.review-link')
  await suggested.click()
  const list=page.locator('.review-line')
  await expect(list).toHaveCount(3)
  for (const [idx,reason] of ['待解疑问','需要重读','尚有疑问'].entries()) await expect(list.nth(idx)).toContainText(reason)
  await list.first().getByText('明天再看').click()
  await expect(list.first()).toContainText('需要重读')
  await expect(list.last()).toContainText('今天复习')
  expect((await server.api('state')).reviews.ch06.snoozeUntil).toBeGreaterThan(Date.now())
  await read.button('继续阅读').click()
  await read.button('设置').click()
  await page.getByRole('switch',{name:'显示复习建议'}).uncheck()
  await page.keyboard.press('Escape')
  await expect(suggested).toHaveCount(0)
  await expect(read.paper.locator('[data-part=ch02] h1')).toBeInViewport()
})

test('第二轮按清单和按主题的前后篇、连续阅读和重启都用当前所选顺序',async({page,server,read})=>{
  const data=await server.api('library')
  const guide=ids(data.rounds[0]).flatMap(id=>data.docs[id].kind==='chapter'?data.docs[id].concepts:[])
  const topics=ids(data.rounds[1])
  const index=guide.findIndex((id,n)=>topics[n]!==id)-1
  expect(index).toBeGreaterThanOrEqual(0)
  const common=guide[index]
  await read.open(common)
  await expect(read.button('下一篇')).toHaveAttribute('title',data.docs[guide[index+1]].title)
  await read.button('下一篇').click()
  await expect(read.paper.locator('.article-head h1').first()).toHaveText(data.docs[guide[index+1]].title)
  await read.button('上一篇').click()
  await read.loaded(common)
  await read.button('计划').click()
  await expect(page.locator('.course-group')).toHaveCount(12)
  await read.button('按主题').click()
  await expect(page.locator('.course-group')).toHaveCount(4)
  for (const [i,length] of [14,18,17,17].entries()){
    await expect(page.locator('.course-group').nth(i).locator('.course-row')).toHaveCount(length)
  }
  await page.getByLabel('按阅读状态筛选').selectOption('unmastered')
  await expect(page.locator('.course-row')).toHaveCount(66)
  await page.keyboard.press('Escape')
  await expect(read.button('下一篇')).toHaveAttribute('title',data.docs[topics[index+1]].title)
  await expect.poll(async()=> (await server.api('state')).settings.conceptOrder).toBe('topics')
  await page.reload()
  await read.loaded(common)
  await expect(read.button('下一篇')).toHaveAttribute('title',data.docs[topics[index+1]].title)
  await page.getByRole('slider',{name:'本篇进度'}).press('End')
  await expect(read.paper.locator('[data-part="'+topics[index+1]+'"]')).toBeAttached()
})
