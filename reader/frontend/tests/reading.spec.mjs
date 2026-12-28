import { test, expect, position, settle } from './fixtures.mjs'

test('阅读中切换分页、分栏、字号和专注模式保持当前文字，重开后可以续读', async ({ page, server, read }) => {
  const { paper, button, open, mode } = read
  const id = 'b02-1'
  await open(id,{i:390,dy:28})
  await paper.evaluate(el => { el.scrollTop += 2250 })
  await page.waitForTimeout(750)
  const anchor = (await server.api('state')).progress[id].pos
  expect(anchor.i).toBeGreaterThan(390)
  const check = async () => {
    await settle(page)
    const state = await position(paper,anchor)
    expect(state,JSON.stringify({anchor:anchor.i, ...state})).toMatchObject({inView:true})
  }
  await check()
  for(const label of ['单页','双页','连续滚动']) {
    await mode(label)
    await check()
  }
  await button('阅读排版').click()
  await button('增大字号').click()
  await button('黑体').click()
  await button('完成').click()
  await check()
  await button('查阅').click()
  await check()
  await button('关闭侧栏').click()
  await button('专注阅读').click()
  await check()
  await page.keyboard.press('Escape')
  await check()
  await page.waitForTimeout(650)
  await server.stop()
  await server.start()
  await page.reload()
  await read.loaded(id)
  await check()
})

test('在双页末尾与前后分段间翻页，左页持续对齐', async ({ page, read }) => {
  const { paper, button } = read
  await read.open('b02-1',{i:390,dy:0},{page:'double'})
  for (let i=0;i<16;i++) {
    await button('下一页').click()
    await settle(page)
    const state=await paper.evaluate(el=>({
      step:el.clientWidth+42, x:el.scrollLeft, first:Number(el.querySelector('[data-block]').dataset.block)
    }))
    expect(Math.abs(state.x/state.step-Math.round(state.x/state.step)),JSON.stringify(state)).toBeLessThan(.01)
  }
})

test('正文跳转与返回可恢复原始段落，概念查阅不会改变已读状态', async ({page, server, read}) => {
  await read.open('ch02')
  await read.paper.evaluate(el=>{el.scrollTop=1320})
  await page.waitForTimeout(700)
  const before=(await server.api('state')).progress.ch02.pos
  await read.button('查阅').click()
  await page.locator('.knowledge-pane .chip').first().click()
  await read.button('在主栏阅读').click()
  await page.keyboard.press('Alt+ArrowLeft')
  await read.loaded('ch02')
  expect((await position(read.paper,before)).inView).toBe(true)
  expect((await server.api('state')).progress.ch02.done).toBeFalsy()
})

test('接近卷末仍显示 99%，最后一段只有一个跨页时正确到达 100%', async({page,read,server})=>{
  const id='b02-1'
  await read.open(id,{i:7021,dy:28})
  await expect(page.locator('.read-meter span').first()).toHaveText('本篇 99%')
  await read.mode('双页')
  await page.getByRole('slider',{name:'本篇进度'}).press('End')
  // A footer can fragment across pages. Its final action must be on screen.
  const end=page.locator('[data-end="b02-1"] .finish-row')
  await expect(end).toBeInViewport()
  await expect(page.locator('.read-meter span').first()).toHaveText('本篇 100%')
  await expect.poll(async()=> (await server.api('state')).progress[id].percent).toBe(100)
  await page.reload()
  await expect(end).toBeInViewport()
  await read.button('下一页').click()
  await read.loaded('b02-2')
  await read.button('上一页').click()
  await expect(end).toBeInViewport()
  await expect(page.locator('.read-meter span').first()).toHaveText('本篇 100%')
  await page.setViewportSize({width:1440,height:640})
  await read.mode('单页')
  const slider=page.getByRole('slider',{name:'本篇进度'})
  await slider.press('Home')
  await expect(page.locator('.central .article-head')).toBeInViewport()
  await slider.press('End')
  await expect(end).toBeInViewport()
  await page.waitForTimeout(690)
  await page.reload()
  await expect(end).toBeInViewport()
})

test('一屏能读完的文章区分首次打开和主动跳末，三种布局重开都保持篇末',async({page,read,server})=>{
  await page.setViewportSize({width:1680,height:1660})
  await read.open('essay8')
  const slider=page.getByRole('slider',{name:'本篇进度'})
  const meter=page.locator('.read-meter span').first()
  const end=page.locator('[data-end=essay8] .finish-row')
  const state=async()=> (await server.api('state')).progress.essay8
  for (const mode of ['连续滚动','单页','双页']) {
    await read.mode(mode)
    await expect(end).toBeInViewport()
    await expect(meter).toHaveText('本篇 0%')
    await slider.press('End')
    await expect(meter).toHaveText('本篇 100%')
    await expect.poll(state).toMatchObject({percent:100,pos:{end:true}})
    await page.reload()
    await read.loaded('essay8')
    await expect(end).toBeInViewport()
    await expect(meter).toHaveText('本篇 100%')
    await slider.press('Home')
    await expect(meter).toHaveText('本篇 0%')
    await expect.poll(state).toMatchObject({percent:0})
    expect((await state()).pos.end).toBeUndefined()
  }
})
