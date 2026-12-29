import assert from 'node:assert/strict'
import { expect } from '@playwright/test'

// Keep the real reader open while the local fixture finishes a commission.
// Use a new browser context so that a previously saved position cannot pass
// this check if the service failed to persist it.
export async function readDuringResearch(browser, app, width) {
  const page = await browser.newPage({ viewport: { width, height: 840 }, serviceWorkers: 'block' })
  const issues = []
  const button = name => page.getByRole('button', { name, exact: true })
  const reading = page.getByRole('main', { name: '读本正文' })
  const position = () => reading.evaluate(element => element.scrollTop)
  const close = () => page.close()
  try {
    page.on('pageerror', error => issues.push(error.name))
    await page.route('**/*', route => {
      const url = new URL(route.request().url())
      if (url.origin === app.origin) return route.continue()
      issues.push(url.protocol)
      return route.abort()
    })
    const sample = await app.api('groups/learning')
    assert.equal(sample.chapters.length, 3)
    assert.equal(sample.concepts.length, 4)
    const citations = Object.keys(sample.citations)
    assert.equal(citations.length, 5)
    const pending = page.waitForResponse(response => response.url() === app.origin + '/api/commissions')
    await page.goto(app.origin)
    assert.ok((await (await pending).json()).some(item => item.status === 'running'))
    await page.getByRole('link', { name: '开始试读', exact: true }).click()
    await expect(reading).toBeVisible()
    await reading.focus()
    const saved = page.waitForResponse(response => response.url().endsWith('/progress') && response.request().method() === 'PUT')
    await reading.evaluate(element => { element.scrollTop = 430 })
    assert.ok((await saved).ok())
    const scroll = await position()
    assert.ok(scroll > 0)

    async function verify(groupId) {
      const notice = page.getByRole('complementary', { name: '成书通知' })
      await expect(notice.getByRole('link')).toHaveAttribute('href', '#read/' + groupId)
      await expect(reading).toBeFocused()
      assert.equal(await position(), scroll)
      await button('关闭成书通知').click()
      assert.equal(await position(), scroll)
      await page.reload()
      await expect.poll(async () => Math.abs(await position() - scroll)).toBeLessThan(36)

      // Exercise the actual numbers rendered in the text, not the order of
      // the citations dictionary, which can differ from the reading order.
      const refs = new Set(sample.chapters.flatMap(c => c.blocks.flatMap(p => p.citations)))
      assert.deepEqual(refs, new Set(citations))
      let n = 0
      for (const id of refs) {
        const link = button('核验引文 ' + (++n)).first()
        await link.scrollIntoViewIfNeeded()
        const before = await position()
        await link.click()
        await expect(page.locator('.source-target mark')).toHaveText(sample.citations[id].quote)
        await page.keyboard.press('Escape')
        await expect(link).toBeFocused()
        assert.equal(await position(), before)
      }
      const card = page.getByLabel('概念词卡', { exact: true })
      let cardLinks = 0
      for (const term of sample.concepts) {
        await reading.getByRole('button', { name: term.title, exact: true }).first().click()
        await expect(card).toContainText(term.definition)
        for (const id of term.citations) {
          const quote = sample.citations[id].quote
          await card.getByTitle(quote, { exact: true }).click()
          await expect(page.locator('.source-target mark')).toHaveText(quote)
          await button('返回查阅').click()
          await expect(card).toBeVisible()
          cardLinks++
        }
        await button('关闭词卡').click()
      }
      await button('概念索引').click()
      await button('关系图').click()
      await expect(page.locator('.graph-node')).toHaveCount(sample.concepts.length)
      await expect(page.locator('.edge-label')).toHaveCount(3)
      await page.keyboard.press('Escape')
      await button('试读卷主干图').click()
      const spine = page.getByRole('dialog', { name: /试读卷主干图/ })
      await expect(spine.locator('.wb-graph-node.is-cite')).toHaveCount(citations.length)
      await expect(spine.locator('.wb-graph-node.is-gap')).toHaveCount(0)
      await page.keyboard.press('Escape')
      await expect(button('试读卷主干图')).toBeFocused()
      assert.deepEqual(issues, [])
      return { width, positionSaved: scroll, citations: refs.size, cards: sample.concepts.length, cardLinks }
    }
    return { close, verify }
  } catch (error) {
    await close()
    throw error
  }
}
