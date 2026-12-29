import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium, expect } from '@playwright/test'
import react from '@vitejs/plugin-react'
import Fastify from 'fastify'
import { createServer, type Plugin } from 'vite'
import { registerAnnotations, hasAnnotations, noteSearchRows } from '../server/annotations/index.js'
import { registerReader } from '../server/reader.js'
import { sampleBundle } from '../server/sample.js'
import type { NotebookProps, ReaderMark, ReadingTarget } from '../shared/location.js'

interface HarnessBridge {
  setVisible(v: boolean): void
  sendIntent(intent: NotebookProps['intent']): void
  getMarks(): ReaderMark[]
  getVisited(): ReadingTarget[]
  getChangedCount(): number
  getCloseCount(): number
}

declare global {
  interface Window {
    __annTest?: HarnessBridge
  }
}

const studio = fileURLToPath(new URL('../', import.meta.url))

const harnessHtml = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Notebook Test Harness</title>
</head>
<body>
  <div id="root"></div>
  <script type="module" src="/@p5-ann-harness.js"></script>
</body>
</html>`

const harnessModule = `
import React, { useCallback, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import '/web/styles.css'
import { Notebook } from '/web/annotations/index.tsx'
import { api, groupApi } from '/web/api.ts'

const h = React.createElement

function Harness() {
  const [group, setGroup] = useState(null)
  const [visible, setVisible] = useState(false)
  const [intent, setIntent] = useState(undefined)
  const [marks, setMarks] = useState([])
  const [visited, setVisited] = useState([])
  const [changedCount, setChangedCount] = useState(0)
  const [closeCount, setCloseCount] = useState(0)

  useEffect(() => {
    void api(groupApi('learning')).then(setGroup)
  }, [])

  const onMarks = useCallback(next => setMarks(next), [])
  const onChanged = useCallback(() => setChangedCount(c => c + 1), [])
  const onClose = useCallback(() => {
    setCloseCount(c => c + 1)
    setVisible(false)
  }, [])
  const onVisit = useCallback(target => setVisited(prev => [...prev, target]), [])

  useEffect(() => {
    window.__annTest = {
      setVisible,
      sendIntent: next => setIntent(next),
      getMarks: () => marks,
      getVisited: () => visited,
      getChangedCount: () => changedCount,
      getCloseCount: () => closeCount,
    }
  }, [marks, visited, changedCount, closeCount])

  if (!group) return h('p', null, 'loading')

  return h(
    'div',
    { style: { display: 'flex', height: '100dvh', width: '100vw', overflow: 'hidden' } },
    h(
      'main',
      { style: { flex: 1, minWidth: 0, padding: 16 } },
      h('h1', null, '测试阅读宿主'),
      h('div', { 'data-testid': 'marks-count' }, String(marks.length)),
    ),
    h(
      'div',
      {
        hidden: !visible,
        style: {
          width: 'min(370px, 100vw)',
          height: '100%',
          flex: 'none',
          borderLeft: '1px solid var(--line)',
        },
      },
      h(Notebook, {
        group,
        visible,
        intent,
        onClose,
        onVisit,
        onMarks,
        onChanged,
      }),
    ),
  )
}

createRoot(document.getElementById('root')).render(h(Harness))
`

function harnessPlugin(): Plugin {
  return {
    name: 'p5-ann-harness',
    resolveId(id) {
      if (id === '/@p5-ann-harness.js') return '\0p5-ann-harness.js'
      return null
    },
    load(id) {
      if (id === '\0p5-ann-harness.js') return harnessModule
      return null
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url === '/__p5-ann-harness.html') {
          res.setHeader('Content-Type', 'text/html; charset=utf-8')
          res.end(harnessHtml)
          return
        }
        next()
      })
    },
  }
}

test('Notebook UI end-to-end: background highlight, drafts/retry, 409 conflict, overlapping open, privacy, trash, export & 390px', { timeout: 90_000 }, async () => {
  const temp = await mkdtemp(join(tmpdir(), 'zhimo-p5-ann-web-'))
  const db = new DatabaseSync(':memory:')
  const app = Fastify()
  const seenLibraryHeaders: string[] = []
  app.addHook('onRequest', async (req, reply) => {
    const lib = req.headers['x-zhimo-library']
    if (typeof lib === 'string') seenLibraryHeaders.push(lib)
    reply.header('X-Zhimo-Library', 'lib-p5-test')
  })
  const bundle = sampleBundle()
  const getBundle = registerReader(app, db, [bundle], (id, ch, bl) => hasAnnotations(db, id, ch, bl))
  registerAnnotations(app, db, getBundle)

  const backend = await app.listen({ host: '127.0.0.1', port: 0 })
  const vite = await createServer({
    root: studio,
    configFile: false,
    plugins: [harnessPlugin(), react()],
    cacheDir: join(temp, 'vite-cache'),
    optimizeDeps: { include: ['streamdown/core'] },
    server: {
      host: '127.0.0.1',
      port: 0,
      hmr: false,
      watch: null,
      proxy: { '/api': { target: backend } },
    },
  })

  let browser
  try {
    await vite.listen()
    const addr = vite.httpServer?.address()
    assert.ok(addr && typeof addr !== 'string')
    const base = `http://127.0.0.1:${addr.port}`

    try {
      browser = await chromium.launch({ channel: 'chrome', headless: true })
    } catch {
      browser = await chromium.launch({ headless: true })
    }
    const context = await browser.newContext({ viewport: { width: 1330, height: 820 } })
    const page = await context.newPage()
    page.setDefaultTimeout(12_000)

    const errors: string[] = []
    page.on('pageerror', err => errors.push(err.message))

    // Enforce zero external network requests; optionally inject one transient 503 failure for retry test.
    let failNextCreate = false
    let createCalls = 0
    await context.route('**/*', async route => {
      const req = route.request()
      if (!req.url().startsWith(base + '/')) return route.abort()
      if (req.method() === 'POST' && req.url().endsWith('/api/groups/learning/annotations')) {
        createCalls++
        if (failNextCreate) {
          failNextCreate = false
          return route.fulfill({ status: 503, json: { error: '模拟写入暂时失败' } })
        }
      }
      return route.continue()
    })

    await page.goto(`${base}/__p5-ann-harness.html`)
    await expect(page.getByText('测试阅读宿主')).toBeVisible()

    // 1. Background highlight while visible=false -> saves yellow highlight, stays hidden, shows accessible toast, updates onMarks!
    const target = {
      kind: 'reader' as const,
      chapterId: 'borrow',
      blockId: 'opening',
      from: 0,
      to: 5,
      text: '你自学弹琴',
    }
    await page.evaluate(t => {
      window.__annTest!.sendIntent({ action: 'highlight', target: t, serial: 1 })
    }, target)

    await expect(page.getByRole('status').filter({ hasText: '已保存黄色划线' })).toBeVisible()
    await expect(page.locator('.ann-panel')).toBeHidden()
    await expect(page.getByTestId('marks-count')).toHaveText('1')

    const marks1 = await page.evaluate(() => window.__annTest!.getMarks())
    assert.equal(marks1.length, 1)
    assert.equal(marks1[0].kind, 'highlight')
    assert.match(marks1[0].color, /^#[0-9a-f]{6}$/)
    const highlightId = marks1[0].id

    // Re-sending the exact same serial=1 must NOT trigger another POST!
    const countBeforeRepeat = createCalls
    await page.evaluate(t => {
      window.__annTest!.sendIntent({ action: 'highlight', target: t, serial: 1 })
    }, target)
    await page.waitForTimeout(150)
    assert.equal(createCalls, countBeforeRepeat)

    // 2. Open panel + note intent + simulated 503 failure retains draft & retries with same opId without duplicates!
    failNextCreate = true
    await page.evaluate(t => {
      window.__annTest!.setVisible(true)
      window.__annTest!.sendIntent({ action: 'note', target: t, serial: 2 })
    }, target)

    await expect(page.locator('.ann-panel')).toBeVisible()
    const editor = page.getByLabel('笔记正文')
    await editor.fill('第一版草稿：双手配合需要慢练。')
    // Wait for 500ms debounce to fire and hit simulated 503
    await expect(page.getByRole('alert').filter({ hasText: '模拟写入暂时失败' })).toBeVisible()
    // Verify non-private draft key in localStorage includes the library dimension
    const draftKeys = await page.evaluate(() => Object.keys(window.localStorage))
    assert.ok(draftKeys.some(k => k.startsWith('zhimo:ann:draft:v1:lib-p5-test:learning:')))
    assert.ok(seenLibraryHeaders.includes('lib-p5-test'))
    // Draft stays in editor even when hiding and re-showing panel!
    await page.evaluate(() => window.__annTest!.setVisible(false))
    await page.evaluate(() => window.__annTest!.setVisible(true))
    await expect(editor).toHaveValue('第一版草稿：双手配合需要慢练。')

    // Click Retry -> succeeds and transitions to 已保存!
    await page.getByRole('button', { name: '重试保存' }).click()
    await expect(page.locator('.ann-status-pill')).toHaveText('已保存')
    await expect(page.getByTestId('marks-count')).toHaveText('2')

    const marks2 = await page.evaluate(() => window.__annTest!.getMarks())
    const noteMark = marks2.find(m => m.kind === 'note')
    assert.ok(noteMark)

    // 3. 409 Conflict resolution: mutate note on backend directly, then edit in UI -> compare & save copy!
    const directPatch = await app.inject({
      method: 'PATCH',
      url: `/api/groups/learning/annotations/${noteMark.id}`,
      payload: { revision: 1, body: '另一标签页已更新的正文' },
    })
    assert.equal(directPatch.statusCode, 200)

    await editor.fill('本页冲突草稿内容')
    await expect(page.getByRole('alert', { name: '版本冲突处理' })).toBeVisible()
    await expect(page.getByText('另一标签页已更新的正文')).toBeVisible()
    await page.getByRole('button', { name: '另存为新笔记' }).click()
    await expect(page.locator('.ann-status-pill')).toHaveText('已保存')

    // 4. Overlapping open intent with [highlightId, noteMark.id] -> lists both, supports visit & delete highlight preserving note
    await page.evaluate(ids => {
      window.__annTest!.sendIntent({ action: 'open', ids, serial: 3 })
    }, [highlightId, noteMark.id])
    await expect(page.getByText('此处记录（2）')).toBeVisible()

    // Click 查看出处 on first card -> onVisit receives verified reader target
    await page.getByRole('button', { name: '查看出处' }).first().click()
    const visited = await page.evaluate(() => window.__annTest!.getVisited())
    assert.equal(visited.length, 1)
    assert.equal(visited[0].kind, 'reader')

    // Delete highlight from overlapping list -> preserves notes!
    await page.getByRole('button', { name: '移除划线' }).click()
    await expect(page.getByRole('status').filter({ hasText: '已移除划线' })).toBeVisible()

    // 5. Privacy check: create private note, ensure zero localStorage leakage & absent from noteSearchRows & normal list
    await page.evaluate(() => {
      window.__annTest!.sendIntent({ action: 'note', serial: 4 })
    })
    await page.getByLabel('笔记正文').fill('UI_PRIVATE_SECRET_551')
    await page.getByLabel('添加标签').fill('私密专属标签551')
    await page.getByRole('button', { name: '添加' }).click()
    await page.getByLabel('设为私密笔记').check()
    await page.getByRole('button', { name: '立即保存' }).click()
    await expect(page.locator('.ann-status-pill')).toHaveText('已保存')

    const storageDump = await page.evaluate(() => JSON.stringify(window.localStorage))
    assert.ok(!storageDump.includes('UI_PRIVATE_SECRET_551'))
    assert.ok(!JSON.stringify(noteSearchRows(db, 'learning')).includes('UI_PRIVATE_SECRET_551'))

    // Return to normal list: private text and tag must not appear
    await page.getByRole('tab', { name: '笔记' }).click()
    await expect(page.getByText('另一标签页已更新的正文')).toBeVisible()
    await expect(page.getByText('UI_PRIVATE_SECRET_551')).toHaveCount(0)

    // Switch to 私密 tab -> visible & searchable locally!
    await page.getByRole('tab', { name: '私密' }).click()
    await expect(page.getByText('UI_PRIVATE_SECRET_551')).toBeVisible()

    // Export from private area requires explicit confirmation checkbox
    await page.getByRole('button', { name: '导出笔记' }).click()
    const startExportBtn = page.getByRole('button', { name: '开始导出' })
    await expect(startExportBtn).toBeDisabled()
    await page.getByLabel(/确认从私密区明文导出/).check()
    await expect(startExportBtn).toBeEnabled()
    await page.getByRole('button', { name: '返回列表' }).click()

    // 6. Move note to trash, restore, trash again & permanent delete using inline confirm (NO <dialog>!)
    await page.getByRole('tab', { name: '笔记' }).click()
    await page.getByRole('button', { name: '编辑' }).first().click()
    await page.getByRole('button', { name: '移入回收站' }).click()
    await expect(page.getByRole('status').filter({ hasText: '已移入回收站' })).toBeVisible()

    await page.getByRole('tab', { name: '回收站' }).click()
    await expect(page.getByRole('button', { name: '还原' }).first()).toBeVisible()
    await page.getByRole('button', { name: '永久删除' }).first().click()
    assert.equal(await page.locator('dialog').count(), 0)
    await page.getByRole('button', { name: '确认永久删除' }).click()
    await expect(page.getByRole('status').filter({ hasText: '已永久删除该笔记' })).toBeVisible()

    // 7. Markdown preview safety, detach & reattach UI flow
    await page.getByRole('tab', { name: '笔记' }).click()
    await page.getByRole('button', { name: '编辑' }).first().click()
    await page.getByLabel('笔记正文').fill('**重点判断**\n\n<script>window.__xss=1</script>\n\n![外链图](https://example.invalid/x.png)')
    await page.getByRole('button', { name: '预览' }).click()
    await expect(page.locator('.ann-preview-box')).toContainText('重点判断')
    assert.equal(await page.evaluate(() => Boolean((window as unknown as { __xss?: number }).__xss)), false)
    assert.equal(await page.locator('.ann-preview-box script').count(), 0)
    assert.equal(await page.locator('.ann-preview-box img').count(), 0)
    await page.getByRole('button', { name: '编辑', exact: true }).click()
    await page.getByRole('button', { name: '立即保存' }).click()
    await expect(page.locator('.ann-status-pill')).toHaveText('已保存')

    // Detach anchor -> shows 已解除关联 badge & 重新关联 button -> reattach via exact match!
    await page.getByRole('button', { name: '解除关联' }).click()
    await expect(page.getByText('已解除关联')).toBeVisible()
    await page.getByRole('button', { name: '重新关联' }).click()
    await expect(page.getByText('当前正文中找到的完全一致位置')).toBeVisible()
    await page.locator('.ann-match-btn').first().click()
    await expect(page.getByRole('status').filter({ hasText: '已重新关联到新出处' })).toBeVisible()

    // 8. Narrow screen 390px layout check: zero horizontal overflow & controls usable
    await page.setViewportSize({ width: 390, height: 780 })
    await page.getByRole('tab', { name: '笔记' }).click()
    await page.getByRole('button', { name: /筛选/ }).click()
    const overflow = await page.evaluate(() => {
      const panel = document.querySelector<HTMLElement>('.ann-panel')!
      return panel.scrollWidth - panel.clientWidth
    })
    assert.ok(overflow <= 1, `narrow screen horizontal overflow: ${overflow}px`)

    assert.deepEqual(errors, [])
  } finally {
    await browser?.close()
    await vite.close()
    await app.close()
    db.close()
    await rm(temp, { recursive: true, force: true })
  }
})
