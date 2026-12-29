import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { expect } from '@playwright/test'
import { waitFor } from './isolation.mjs'
import { answer, prompt } from './seed-history.mjs'

const queries = ['资本', '剩余价值', '生产资料']
const button = (page, name) => page.getByRole('button', { name, exact: true })
const groupPath = id => 'groups/' + encodeURIComponent(id)

async function time(operation) {
  const started = performance.now()
  await operation()
  return performance.now() - started
}

export async function groupsFor(app) {
  const groups = await app.api('groups')
  const sample = groups.find(group => group.sample)
  const ten = groups.filter(group => group.books.length === 10 && !group.sample)
  assert.ok(sample && ten.length === 1, '需要一个公版试读卷和一个独立十书书组。')
  return { sample, ten: ten[0] }
}

export async function reader(browser, app, onIssue) {
  const page = await browser.page(app.origin)
  page.on('pageerror', error => onIssue({ kind: 'page-error', message: error.message }))
  page.on('crash', () => onIssue({ kind: 'browser-page-crash' }))
  page.on('console', message => {
    if (message.type() === 'error') onIssue({ kind: 'browser-console', message: message.text() })
  })
  page.on('response', response => {
    if (response.url().startsWith(app.origin + '/api/') && response.status() >= 500) {
      onIssue({ kind: 'server-http-error', status: response.status(), path: new URL(response.url()).pathname })
    }
  })
  await page.goto(app.origin)
  return page
}

export async function exercise(page, app, groups, seededThread) {
  const { ten, sample } = groups
  const scroller = page.locator('.reading-scroll')
  let group
  const saved = []
  const local = (endpoint, body) => app.api(groupPath(sample.id) + '/' + endpoint, body)
  const click = name => button(page, name).click()
  const readingHeading = next => page.getByRole('heading', { name: next.title, exact: true, level: 1 })
  const openGroup = async next => {
    if (next.id === group?.id) return
    if (group) await page.getByRole('link', { name: '书架', exact: true }).click()
    await page.getByRole('link', { name: `打开《${next.title}》`, exact: true }).click()
    await scroller.waitFor()
    await readingHeading(next).waitFor()
    group = next
  }
  const inGroup = async (next, operation) => {
    const prior = group
    await openGroup(next)
    const result = await operation()
    if (prior) await openGroup(prior)
    return result
  }

  async function search(query) {
    await click('全文检索')
    const input = page.getByLabel('搜索当前书组')
    await input.fill(query)
    const all = page.locator('.zs-hit-main .zs-snippet mark').getByText(query, { exact: true })
    const took = await time(async () => {
      await input.press('Enter')
      await all.first().waitFor()
      await expect(page.locator('.zs-submit-btn')).toBeEnabled()
    })
    await click('关闭全文检索')
    return took
  }

  async function workbench() {
    await click('打开精读 Agent')
    await click('展开 Agent 工作台')
    await page.locator('.agent-work').waitFor()
    const turn = page.locator('.agent-work .turn.assistant').first()
    const display = await time(async () => {
      await page.locator('.work-history .history-item').filter({ hasText: prompt }).click()
      await expect(turn).toContainText(answer)
      if (artifactId) await expect(turn.locator('.wb-action-card').first()).toContainText('已保存笔记')
    })
    return { turn, display }
  }

  async function closeWorkbench() {
    await click('返回精读')
    if (await button(page, '收起 Agent').isVisible()) await click('收起 Agent')
    await scroller.waitFor()
  }

  function mutation(suffix, action) {
    return Promise.all([
      page.waitForResponse(response => response.url().startsWith(app.origin + '/api/') &&
        new URL(response.url()).pathname.endsWith(suffix) && response.request().method() === 'POST'),
      action(),
    ]).then(async ([response]) => {
      assert.ok(response.ok(), `${suffix} HTTP ${response.status()}`)
      return response.json()
    })
  }

  let artifactId
  await openGroup(sample)
  const { turn } = await workbench()
  const action = await mutation('/save', () => turn.getByRole('button', { name: '存为笔记', exact: true }).click())
  assert.equal(action.target.kind, 'note')
  const { item } = await local('annotations/' + action.target.id)
  assert.ok(item.body.includes(answer))
  artifactId = item.artifactIds[0]
  assert.ok(artifactId)
  saved.push({ group: sample.id, item })
  await closeWorkbench()

  const { chapters } = await app.api(groupPath(sample.id))
  const parts = chapters[1].blocks.slice(0, 2).map(block => ({
    chapterId: chapters[1].id, blockId: block.id, text: block.text, from: 0, to: block.text.length,
  }))
  const candidate = { range: { parts }, paragraphs: [{ text: '韩愈说老师能帮助解惑。朋友听录音时，帮你指出了弹琴的问题。', citations: ['ask'] }] }

  const warmed = await app.api(groupPath(ten.id) + '/search', { query: queries[0], scope: 'source' })
  assert.ok(warmed.totalBlocks > 0, '十书原著预热检索无结果。')
  const graphSize = (await app.api(groupPath(ten.id))).concepts.length
  assert.ok(graphSize > 0, '十书缺少概念图数据。')
  await openGroup(ten)
  await search(queries[0])

  const acts = {
    async scroll() {
      const box = await scroller.boundingBox()
      assert.ok(box)
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
      const { top, max, step } = await scroller.evaluate(el => ({
        top: el.scrollTop, max: el.scrollHeight - el.clientHeight, step: Math.round(el.clientHeight * .72),
      }))
      assert.ok(max > 0)
      return { scroll: await time(async () => {
        await page.mouse.wheel(0, top >= max - 2 ? -step : step)
        await page.waitForFunction(prior => Math.abs(document.querySelector('.reading-scroll').scrollTop - prior) > 1, top)
      }) }
    },
    async contents(index) {
      if (await button(page, '收起目录').isVisible()) await click('收起目录')
      await click('目录')
      const section = page.getByRole('navigation', { name: '正文目录' }).getByRole('button')
      await section.first().waitFor()
      const count = await section.count()
      assert.ok(count > 1)
      const chapter = section.nth(index % count)
      const took = await time(async () => {
        await chapter.click()
        await expect(scroller.locator('[data-chapter-heading]:focus')).toBeVisible()
        await expect(chapter).toHaveAttribute('aria-current', 'location')
      })
      await click('收起目录')
      return { contents: took }
    },
    async term(index) {
      const terms = scroller.locator('.inline-term:visible')
      const count = await terms.count()
      assert.ok(count)
      const term = terms.nth(index % Math.min(count, 32))
      await term.scrollIntoViewIfNeeded()
      const termMs = await time(async () => {
        await term.click()
        await page.locator('.term-peek').waitFor()
      })
      await click('关闭词卡')
      return { term: termMs }
    },
    async source(index) {
      const citations = scroller.locator('.citation:visible')
      const count = await citations.count()
      assert.ok(count)
      const cite = citations.nth(index % Math.min(count, 16))
      await cite.scrollIntoViewIfNeeded()
      const prior = await scroller.evaluate(el => el.scrollTop)
      const source = await time(async () => {
        await cite.click()
        await page.locator('.source-dialog mark').first().waitFor()
      })
      await click('返回读本')
      await page.locator('.source-dialog').waitFor({ state: 'hidden' })
      assert.ok(Math.abs((await scroller.evaluate(el => el.scrollTop)) - prior) <= 2, '原著往返改变了读本位置。')
      return { source }
    },
    async graph(index) {
      const global = index % 3 === 0
      return inGroup(global ? ten : group, async () => {
        const nodes = page.locator('.graph-node')
        const elapsed = await time(async () => {
          await click('概念索引')
          await click('关系图')
          if (global) {
            await page.locator('.graph-scope select').selectOption('global')
            await expect(nodes).toHaveCount(graphSize)
          } else await nodes.first().waitFor()
        })
        await page.keyboard.press('Escape')
        await page.locator('.concept-dialog').waitFor({ state: 'hidden' })
        return { [global ? 'graphGlobal' : 'graphLocal']: elapsed }
      })
    },
    async search(index) {
      return inGroup(ten, async () => ({ search: await search(queries[(index + 1) % queries.length]) }))
    },
    async highlight(index) {
      return inGroup(ten, async () => {
        const paragraphs = scroller.locator('[data-kind="p"] [data-reading-text]:visible')
        const count = await paragraphs.count()
        assert.ok(count > 0)
        const text = paragraphs.nth(index % count)
        await text.scrollIntoViewIfNeeded()
        // Time browser rendering between setting the range and the selection menu's first visible frame.
        const selection = await text.evaluate(async el => {
          const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
          await frame()
          await frame()
          const range = document.createRange()
          range.selectNodeContents(el)
          const selection = window.getSelection()
          selection.removeAllRanges()
          const begin = performance.now()
          selection.addRange(range)
          while (!document.querySelector('.selection-menu')?.checkVisibility({ visibilityProperty: true })) {
            if (performance.now() - begin > 3000) throw Error('选区菜单未出现。')
            await frame()
          }
          return performance.now() - begin
        })
        let record
        const highlight = await time(async () => {
          const { item } = await mutation('/annotations', () => click('划线'))
          assert.equal(item.kind, 'highlight')
          assert.ok(item.anchors?.length || item.anchor)
          await text.locator('.reading-ink').first().waitFor()
          record = item
        })
        saved.push({ group: ten.id, item: record })
        return { selection, highlight }
      })
    },
    async note(index) {
      await click('笔记与划线')
      await page.getByTitle('新建独立笔记').click()
      const body = `长测普通笔记 ${index + 1}`
      await page.getByLabel('笔记正文', { exact: true }).fill(body)
      const note = await time(async () => {
        const { item } = await mutation('/annotations', () => click('立即保存'))
        assert.equal(item.body, body)
        await expect(page.locator('.ann-panel:visible')).toContainText('已保存')
        saved.push({ group: group.id, item })
      })
      await click('关闭笔记面板')
      return { note }
    },
    async switchGroup() {
      return { switchGroup: await time(() => openGroup(group.id === ten.id ? sample : ten)) }
    },
    async reopenWorkbench() {
      return inGroup(sample, async () => {
        const opened = performance.now()
        const { display } = await workbench()
        const reopenWorkbench = performance.now() - opened
        await closeWorkbench()
        return { reopenWorkbench, saved: display }
      })
    },
    async rewrite() {
      // P6's offline rewrite fixture. Apply and undo are server transactions on the sample only.
      const preview = await local('rewrites/preview', candidate)
      assert.ok(preview.id && !preview.blocked)
      let revisionId
      const apply = await time(async () => {
        const result = await local(`rewrites/${preview.id}/apply`, { opId: randomUUID() })
        assert.equal(result.group.chapters[1].blocks[0].text, candidate.paragraphs[0].text)
        revisionId = result.revisionId
      })
      const undo = await time(async () => {
        const result = await local(`rewrites/${revisionId}/undo`, { opId: randomUUID() })
        assert.deepEqual(result.group.chapters[1].blocks.map(block => block.text), chapters[1].blocks.map(block => block.text))
      })
      return { apply, undo }
    },
  }

  async function checkpoint() {
    const positions = []
    for (const next of [sample, ten]) {
      await openGroup(next)
      await scroller.evaluate(el => { el.scrollTop = el.scrollHeight })
      const progress = await waitFor(async function savedPosition() {
        const state = await app.api(groupPath(next.id))
        return state.progress?.percent === 100 && state.progress
      })
      positions.push({ group: next, progress })
    }
    await click('阅读设置')
    await click('夜读')
    const preferences = await waitFor(async function savedReadingPreferences() {
      const snapshot = await app.api('reading-preferences')
      return snapshot.readingPreferences?.theme === 'night' && snapshot.recentGroup === ten.id && snapshot
    })
    return { positions, preferences, saved, artifactId, seededThread, sampleId: sample.id, originalBlocks: chapters[1].blocks }
  }

  return { acts, checkpoint }
}

export async function verifyRestart(app, page, checkpoint) {
  const { positions, preferences, saved, artifactId, seededThread, sampleId, originalBlocks } = checkpoint
  assert.deepEqual(await app.api('reading-preferences'), preferences)
  for (const { group, progress } of positions) {
    assert.deepEqual((await app.api(groupPath(group.id))).progress, progress)
    await page.goto(app.origin + '/#read/' + encodeURIComponent(group.id))
    const scroller = page.locator('.reading-scroll')
    await scroller.waitFor()
    await page.getByRole('heading', { level: 1, name: group.title, exact: true }).waitFor()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'night')
    assert.ok(await scroller.evaluate(el => Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop) <= 2), '重启后阅读位置没有恢复。')
  }
  for (const { group, item } of saved) {
    const restored = await app.api(groupPath(group) + '/annotations/' + item.id)
    assert.deepEqual(restored.item, item, `记录重启后不一致：${item.kind} ${item.id}`)
  }
  const base = groupPath(sampleId)
  assert.equal((await app.api(base + '/artifacts/' + artifactId)).content.text, answer)
  assert.deepEqual((await app.api(base)).chapters[1].blocks, originalBlocks)
  const thread = (await app.api(base + '/threads')).find(row => row.id === seededThread)
  assert.deepEqual(thread?.messages.map(message => message.text), [prompt, answer])
  await page.goto(app.origin + '/#work/' + encodeURIComponent(sampleId))
  await page.locator('.work-history .history-item').filter({ hasText: prompt }).click()
  await expect(page.locator('.agent-work .turn.assistant').first()).toContainText(answer)
  await expect(page.locator('.agent-work .wb-action-card').first()).toContainText('已保存笔记')
  return { positions: positions.length, records: saved.length, artifact: true, history: true, readingPreferences: true, rewriteUndone: true }
}
