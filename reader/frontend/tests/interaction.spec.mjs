import { test, expect, settle } from './fixtures.mjs'

async function selectText(page, block, start, count, following=false) {
  const selected=await block.evaluate((el,{start,count,following})=>{
    const point=(node,position)=>{
      const walker=document.createTreeWalker(node,NodeFilter.SHOW_TEXT)
      while(walker.nextNode()) {
        const text=walker.currentNode
        if(position<=text.length) return [text,position]
        position-=text.length
      }
      throw Error('Selection outside paragraph')
    }
    const range=document.createRange()
    range.setStart(...point(el,start))
    range.setEnd(...point(following?el.nextElementSibling:el,following?count:start+count))
    const s=getSelection()
    s.removeAllRanges()
    s.addRange(range)
    el.dispatchEvent(new MouseEvent('mouseup',{bubbles:true}))
    return s.toString()
  },{start,count,following})
  const toolbar=page.getByRole('toolbar',{name:'选段工具'})
  await expect(toolbar).toBeVisible()
  const rect=await toolbar.boundingBox()
  const area=page.viewportSize()
  expect(rect.x).toBeGreaterThanOrEqual(0)
  expect(rect.y).toBeGreaterThanOrEqual(0)
  expect(rect.x+rect.width).toBeLessThanOrEqual(area.width)
  expect(rect.y+rect.height).toBeLessThanOrEqual(area.height)
  return {selected,toolbar}
}

test('选段工具五种标记、跨段批注、纠错与书签持久化，支持窄窗口',async({page,server,read})=>{
  await read.open('ch00')
  const block=read.paper.locator('[data-doc=ch00][data-block="0"]')
  const values=[['划线','underline'],['定义','double'],['疑问','question'],['重点','highlight'],['收藏','star']]
  for(const [idx,[button,kind]] of values.entries()) {
    const {toolbar,selected}=await selectText(page,block,idx*8,6)
    await toolbar.getByRole('button',{name:button,exact:true}).click()
    if(kind==='question'){
      await page.getByPlaceholder('写下自己的理解或疑问…').fill('怎样解释这种关系？')
      await read.button('保存并关闭').click()
    }
    await expect(block.locator('.mark-'+kind)).toHaveText(selected)
  }
  await page.setViewportSize({width:390,height:844})
  await page.keyboard.press('m')
  await settle(page)
  const cross=await selectText(page,block,49,12,true)
  await cross.toolbar.getByRole('button',{name:'批注',exact:true}).click()
  await page.getByPlaceholder('写下自己的理解或疑问…').fill('**暂定理解**\n\n<script>window.evil=1</script><img src="https://example.invalid/track">')
  await page.getByPlaceholder('标签，用逗号分隔').fill('继续思考，交叉验证')
  await read.button('预览 Markdown').click()
  await expect(page.locator('.editor .markdown strong')).toHaveText('暂定理解')
  await expect(page.locator('.editor .markdown img,.editor .markdown script')).toHaveCount(0)
  await read.button('保存并关闭').click()
  const correction=await selectText(page,block,41,4)
  await correction.toolbar.getByRole('button',{name:'纠错'}).click()
  await page.getByPlaceholder('写下自己的理解或疑问…').fill('保留抽取稿并记录建议。')
  await read.button('保存并关闭').click()
  await expect(page.locator('.dialog-editor')).toHaveCount(0)
  await read.paper.focus()
  await page.keyboard.press('Control+d')
  await expect(read.button('移除书签')).toBeVisible()
  await expect.poll(async()=> (await server.api('notes')).length).toBe(8)
  const records=await server.api('notes')
  const comment=records.find(n=>n.kind==='note')
  expect(comment.parts).toHaveLength(2)
  expect(comment.tags).toEqual(['继续思考','交叉验证'])
  expect(comment.loc.hash).toBeTruthy()
  expect(comment.loc.version).toBeTruthy()
  expect(comment.loc.after).toBeTruthy()
  expect(comment.created).toBeGreaterThan(0)
  await page.reload()
  await read.loaded('ch00')
  for(const [,kind] of values) await expect(block.locator('.mark-'+kind)).toBeAttached()
  await expect(read.paper.locator('[data-doc=ch00] .mark-note')).toHaveCount(2)
  await expect(block.locator('.mark-correction')).toBeAttached()
  await expect(read.button('移除书签')).toBeVisible()
  await page.keyboard.press('Control+k')
  await page.getByLabel('搜索范围').selectOption('notes')
  await page.getByLabel('搜索词').fill('继续思考')
  await page.locator('.hit strong').click()
  await expect(page.getByPlaceholder('写下自己的理解或疑问…')).toHaveValue(/暂定理解/)
})

test('五套主题、四款字体、排版范围和概念开关即时生效并在重开后保留',async({page,server,read})=>{
  await read.open('ch02')
  await expect(read.paper.locator('.term').first()).toBeAttached()
  await read.button('阅读排版').click()
  const colors=new Set()
  for(const theme of ['暖色纸张','纯黑白','浅绿','深色','学术灰白']){
    await page.locator('.themes button').filter({hasText:theme}).click()
    await settle(page)
    colors.add(await page.locator('.zhimo').evaluate(n=>getComputedStyle(n).backgroundColor))
  }
  expect(colors.size).toBe(5)
  const families=new Set()
  for (const font of ['宋体','黑体','楷体','仿宋']) {
    await read.button(font).click()
    families.add(await page.locator('.central article').first().evaluate(el=>getComputedStyle(el).fontFamily))
  }
  expect(families.size).toBe(4)
  for(const [name,min,max] of [['字号',14,36],['行高',1.4,2.6],['字距',0,.2],['段距',.3,2],['栏宽',520,1100]]){
    const slider=page.getByRole('slider',{name,exact:true})
    await slider.press('Home')
    await expect(slider).toHaveValue(String(min))
    await slider.press('End')
    await expect(slider).toHaveValue(String(max))
  }
  await page.getByRole('switch',{name:'自动标注概念'}).uncheck()
  await page.getByRole('switch',{name:'长段落分段显示'}).check()
  await page.getByRole('switch',{name:'关闭过渡动画'}).check()
  await page.getByRole('switch',{name:'首行缩进'}).uncheck()
  await read.button('完成').click()
  await expect(read.paper.locator('.term')).toHaveCount(0)
  await expect.poll(async()=> (await server.api('state')).settings).toMatchObject({
    font:'fang',size:36,width:1100,tracking:0.2,spacing:2,leading:2.6,tips:false,indent:false,split:true,noMotion:true,
  })
  await page.reload()
  await read.loaded('ch02')
  await expect(read.paper.locator('.term')).toHaveCount(0)
  await expect(read.paper.locator('.article').first()).toHaveCSS('font-size','36px')
  await read.button('阅读排版').click()
  await read.button('恢复默认排版').click()
  await read.button('完成').click()
  await expect(read.paper.locator('.term').first()).toBeAttached()
  await expect(read.paper.locator('.article').first()).toHaveCSS('font-size','20px')
})

test('键盘与细粒度滚轮移动、专注模式、长表格放大和源文档',async({page,read})=>{
  await read.open()
  const y=()=>read.paper.evaluate(el=>el.scrollTop)
  await read.paper.focus()
  await page.mouse.move(680,495)
  for(let i=0;i<9;i++) await page.mouse.wheel(0,3.5)
  await expect.poll(y).toBeGreaterThan(15)
  for(const key of ['ArrowDown','PageDown','Space','PageUp','ArrowUp']){
    const before=await y()
    await page.keyboard.press(key)
    await settle(page)
    if(key.endsWith('Up')) expect(await y()).toBeLessThan(before)
    else expect(await y()).toBeGreaterThan(before)
  }
  await page.keyboard.press('f')
  await expect(page.locator('.app-header,.sidebar,.side-rail,.footbar')).toHaveCount(0)
  await page.mouse.move(1418,24)
  await expect(read.button('退出专注')).toBeVisible()
  await page.keyboard.press('Escape')
  await read.paper.locator('.zoom-table').first().click()
  await expect(page.locator('.dialog-table .wide-table th').first()).toHaveText('词')
  await page.keyboard.press('Escape')
  await read.button('查阅').click()
  await read.button('源文档').click()
  await expect(page.locator('.dialog-raw pre')).toContainText('# 如何读这份精华')
})
