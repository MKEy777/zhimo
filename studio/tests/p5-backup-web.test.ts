import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium, expect } from '@playwright/test'
import type { Browser } from '@playwright/test'
import react from '@vitejs/plugin-react'
import Fastify from 'fastify'
import { createServer, type Plugin } from 'vite'
import { registerBackup } from '../server/backup/index.js'
import { readSwitchState } from '../server/backup/bootstrap.js'
import { READING_PREFERENCES_MIGRATION, runMigrations } from '../server/backup/migrate.js'
import { registerReader } from '../server/reader.js'
import { sampleBundle } from '../server/sample.js'
import { registerReadingPreferences } from '../server/system/reading-preferences.js'

const studio = fileURLToPath(new URL('../', import.meta.url))
let browser: Browser

before(async () => {
  try { browser = await chromium.launch({ channel: 'chrome', headless: true }) }
  catch { browser = await chromium.launch({ headless: true }) }
})

after(async () => {
  await browser?.close()
})

function sha256(text: string) {
  return createHash('sha256').update(text).digest('hex')
}

function backupHarnessPlugin(): Plugin {
  const virtualEntryId = '\0backup-harness-entry.js'
  return {
    name: 'backup-dialog-harness',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url === '/backup-test.html' || req.url === '/') {
          res.setHeader('Content-Type', 'text/html; charset=utf-8')
          res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>知墨备份测试</title></head><body><div id="root"></div><script type="module" src="/@id/__x00__backup-harness-entry.js"></script></body></html>`)
          return
        }
        next()
      })
    },
    resolveId(id) {
      if (id === virtualEntryId || id === '/@id/__x00__backup-harness-entry.js') return virtualEntryId
      return null
    },
    load(id) {
      if (id !== virtualEntryId) return null
      return `
        import React, { useState } from 'react'
        import { createRoot } from 'react-dom/client'
        import './web/styles.css'
        import { BackupDialog } from './web/backup/index'
        import { useReadingPreferences } from './web/reading/preferences'
        function Harness() {
          useReadingPreferences()
          const [open, setOpen] = useState(true)
          return React.createElement(
            'main',
            { style: { padding: 16 } },
            React.createElement('button', { type: 'button', className: 'outline', onClick: () => setOpen(true) }, '数据与备份'),
            open ? React.createElement(BackupDialog, { onClose: () => setOpen(false) }) : null,
          )
        }
        createRoot(document.getElementById('root')).render(React.createElement(Harness))
      `
    },
  }
}

async function createUiSession(viewport: { width: number; height: number }) {
  const dataDir = mkdtempSync(join(tmpdir(), 'zhimo-p5-ui-'))
  const viteCache = join(dataDir, 'vite-cache')
  const db = new DatabaseSync(join(dataDir, 'studio.sqlite3'))
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;')
  runMigrations(db, [READING_PREFERENCES_MIGRATION])

  // Seed REAL production annotation schema (valid source_block note + drifted public + drifted private)
  db.exec(`
    CREATE TABLE annotation (
      group_id TEXT NOT NULL,
      id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('highlight', 'note')),
      body TEXT NOT NULL DEFAULT '',
      color TEXT NOT NULL DEFAULT '',
      private INTEGER NOT NULL DEFAULT 0 CHECK (private IN (0, 1)),
      revision INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      deleted_at INTEGER,
      PRIMARY KEY (group_id, id)
    );
    CREATE TABLE annotation_anchor (
      group_id TEXT NOT NULL,
      annotation_id TEXT NOT NULL,
      seq INTEGER NOT NULL DEFAULT 0,
      target_kind TEXT NOT NULL CHECK (target_kind IN ('reader', 'source', 'concept', 'block')),
      book_id TEXT NOT NULL DEFAULT '',
      chapter_id TEXT NOT NULL DEFAULT '',
      block_id TEXT NOT NULL DEFAULT '',
      source_id TEXT NOT NULL DEFAULT '',
      source_block INTEGER,
      concept_id TEXT NOT NULL DEFAULT '',
      start_offset INTEGER,
      end_offset INTEGER,
      excerpt TEXT NOT NULL DEFAULT '',
      content_hash TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'attached' CHECK (status IN ('attached', 'stale', 'detached')),
      PRIMARY KEY (group_id, annotation_id, seq),
      FOREIGN KEY (group_id, annotation_id) REFERENCES annotation(group_id, id) ON DELETE CASCADE
    );
  `)
  const now = Date.now()
  const sample = sampleBundle()
  const xunziText = sample.sources[0].blocks[2].text
  // Valid source note on learning-xunzi block 2 offset 37..41 ("善假于物") — must NOT be flagged!
  db.prepare('INSERT INTO annotation VALUES (?, ?, ?, ?, ?, 0, 1, ?, ?, NULL)')
    .run('learning', 'a-src', 'note', '荀子原句笔记', 'amber', now, now)
  db.prepare('INSERT INTO annotation_anchor VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run('learning', 'a-src', 'source', 'xun', '', '', 'learning-xunzi', 2, '', 37, 41, '善假于物', sha256(xunziText), 'attached')
  // Drifted public note
  db.prepare('INSERT INTO annotation VALUES (?, ?, ?, ?, ?, 0, 1, ?, ?, NULL)')
    .run('learning', 'a1', 'note', '公开笔记', 'amber', now, now)
  db.prepare('INSERT INTO annotation_anchor VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run('learning', 'a1', 'reader', '', 'borrow', 'decision', '', null, '', 0, 4, '失配摘录', 'bad-hash', 'attached')
  // Drifted private note (must NOT leak excerpt!)
  db.prepare('INSERT INTO annotation VALUES (?, ?, ?, ?, ?, 1, 1, ?, ?, NULL)')
    .run('learning', 'a2', 'note', '私密内容绝不外泄', 'blue', now, now)
  db.prepare('INSERT INTO annotation_anchor VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run('learning', 'a2', 'reader', '', 'borrow', 'decision', '', null, '', 0, 6, 'PRIVATE_ONLY_TEXT', 'bad-hash', 'attached')

  // Write saved browser-settings.json to test one-click apply in "资料库与回退" tab
  writeFileSync(join(dataDir, 'browser-settings.json'), JSON.stringify({
    version: 1,
    readingPreferences: { size: 24, theme: 'white' },
    recentGroup: 'learning',
  }), 'utf8')

  let restartTriggered = false
  const instanceId = 'backup-web-instance'
  const bootId = 'backup-web-boot'
  const app = Fastify({ bodyLimit: 256 * 1024 })
  app.addHook('onRequest', async (req, res) => {
    res.header('X-Zhimo-Instance', instanceId)
    res.header('X-Zhimo-Library', 'original')
    if (req.url.startsWith('/api/') && req.url !== '/api/health' && req.headers['x-zhimo'] !== 'studio') {
      return res.code(403).send({ error: '缺少 X-Zhimo' })
    }
  })
  app.get('/api/health', async () => ({ app: 'zhimo-studio', version: 1, instanceId, bootId }))
  registerReadingPreferences(app, db)
  registerReader(app, db, [sampleBundle()])
  await registerBackup(app, {
    db,
    dataDir,
    defaultDir: dataDir,
    customDir: false,
    instanceId,
    bootId,
    busy: () => false,
    onScheduleRestart: () => { restartTriggered = true },
  })
  const backend = await app.listen({ host: '127.0.0.1', port: 0 })
  const vite = await createServer({
    root: studio,
    configFile: false,
    cacheDir: viteCache,
    plugins: [react(), backupHarnessPlugin()],
    server: { host: '127.0.0.1', port: 0, proxy: { '/api': { target: backend } }, hmr: false, watch: null },
  })
  await vite.listen()
  const address = vite.httpServer?.address()
  assert.ok(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}`

  const context = await browser.newContext({ viewport, acceptDownloads: true })
  await context.route('**/*', route => route.request().url().startsWith(base + '/') ? route.continue() : route.abort())
  const page = await context.newPage()
  const errors: string[] = []
  page.on('pageerror', err => errors.push(err.message))

  return {
    page,
    base,
    dataDir,
    errors,
    wasRestartTriggered: () => restartTriggered,
    async close() {
      await context.close()
      await vite.close()
      await app.close()
      db.close()
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 })
    },
  }
}

test('桌面端 BackupDialog 全流程：创建下载、损坏包拦截、预检确认、恢复隔离与浏览器设置应用', { timeout: 60_000 }, async () => {
  const ui = await createUiSession({ width: 1330, height: 860 })
  const { page, base, dataDir } = ui
  try {
    await page.addInitScript(() => {
      if (sessionStorage.getItem('legacy-seeded')) return
      sessionStorage.setItem('legacy-seeded', '1')
      localStorage.setItem('zhimo-reading-preferences', JSON.stringify({ size: 23, theme: 'night' }))
      localStorage.setItem('zhimo-recent-group', JSON.stringify('learning'))
    })
    await page.goto(base)

    const dialog = page.getByRole('dialog', { name: '数据与备份' })
    await expect(dialog).toBeVisible()
    await expect(dialog).toContainText('当前资料库内容')
    await expect(dialog).toContainText('Codex 会话、账号指纹')
    await expect(dialog).toContainText('Codex 登录令牌')
    await expect(dialog).toContainText('恢复后在本机重新登录 Codex')
    await expect(dialog).toContainText('字号 23 · 主题 夜读')

    // 1. Create backup and download it
    await dialog.getByRole('button', { name: '创建完整备份', exact: true }).last().click()
    await expect(dialog.getByRole('button', { name: '下载备份文件' })).toBeVisible({ timeout: 15_000 })

    const downloadPromise = page.waitForEvent('download')
    await dialog.getByRole('button', { name: '下载备份文件' }).click()
    const download = await downloadPromise
    const savedArchive = join(dataDir, 'downloaded.zmbak')
    await download.saveAs(savedArchive)
    assert.ok(readFileSync(savedArchive).length > 100)

    // 2. Switch to "检查与恢复", first upload a corrupted file and verify clear error alert
    await dialog.getByRole('button', { name: '检查与恢复' }).click()
    const badFile = join(dataDir, 'corrupt.zmbak')
    writeFileSync(badFile, 'CORRUPTED_FILE_BYTES')
    const input = dialog.locator('input[type="file"]')
    await input.setInputFiles(badFile)
    await expect(dialog.getByRole('alert')).toContainText('格式不正确')

    // 3. Upload valid backup archive and verify preflight report & confirmation gate
    await input.setInputFiles(savedArchive)
    await expect(dialog).toContainText('校验通过 · 核对恢复内容', { timeout: 15_000 })
    await expect(dialog).toContainText('恢复完成后需要重新配置模型服务和 API 密钥')
    await expect(dialog).toContainText('账号不同则历史保留、桌面线程不沿用')
    // Valid source_block note ("善假于物") must NOT appear as unlocatable; only 2 drifted notes!
    await expect(dialog).toContainText('未能精确重挂的划线或笔记（2 条）')
    await expect(dialog).toContainText('失配摘录')
    await expect(dialog).toContainText('私密记录（内容已隐藏）')
    await expect(dialog).not.toContainText('PRIVATE_ONLY_TEXT')

    const commitBtn = dialog.getByRole('button', { name: '确认恢复到新资料库' })
    await expect(commitBtn).toBeDisabled()
    await dialog.getByRole('checkbox', { name: /确认将此备份恢复到新的独立隔离目录/ }).check()
    await expect(commitBtn).toBeEnabled()

    // 4. Commit restore to isolated directory
    await commitBtn.click()
    await expect(dialog).toContainText('新资料库已准备就绪', { timeout: 15_000 })
    await expect(dialog.getByRole('button', { name: '切换并重启' })).toBeVisible()

    // 5. Inspect "资料库与回退" tab: apply saved browser preferences & verify restored library entry
    await dialog.getByRole('button', { name: '资料库与回退' }).click()
    await expect(dialog).toContainText('已恢复的独立资料库')
    await expect(dialog).toContainText('lib-')
    await expect(dialog).toContainText('launch.ps1 -Rollback')

    await dialog.getByRole('button', { name: '应用到当前资料库' }).click()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'white')
    await expect.poll(async () => {
      const result = await page.request.get(base + '/api/reading-preferences', { headers: { 'X-Zhimo': 'studio' } })
      return result.json()
    }).toEqual({ version: 1, readingPreferences: { size: 24, theme: 'white' }, recentGroup: 'learning' })
    assert.equal(await page.evaluate(() => localStorage.getItem('zhimo-reading-preferences')), null)

    // Verify switching stages switch pointer cleanly
    await dialog.getByRole('button', { name: '切换并重启' }).click()
    await expect.poll(() => ui.wasRestartTriggered()).toBe(true)
    assert.equal(readSwitchState(dataDir)?.status, 'pending')
    assert.deepEqual(ui.errors, [])
  } finally {
    await ui.close()
  }
})

test('390px 窄屏 BackupDialog 全部标签页可用且无横向溢出', { timeout: 60_000 }, async () => {
  const ui = await createUiSession({ width: 390, height: 844 })
  const { page, base } = ui
  try {
    await page.goto(base)
    const dialog = page.getByRole('dialog', { name: '数据与备份' })
    await expect(dialog).toBeVisible()

    for (const tabName of ['创建完整备份', '检查与恢复', '资料库与回退']) {
      await dialog.getByRole('navigation', { name: '备份功能分区' }).getByRole('button', { name: tabName }).click()
      const overflow = await dialog.evaluate(node => node.scrollWidth - node.clientWidth)
      assert.ok(overflow <= 1, `Tab "${tabName}" should not overflow horizontally on 390px (overflow=${overflow})`)
      const pageWidth = await page.evaluate(() => document.documentElement.scrollWidth)
      assert.equal(pageWidth, 390, `Page width should stay 390px on tab "${tabName}"`)
    }

    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    assert.deepEqual(ui.errors, [])
  } finally {
    await ui.close()
  }
})
