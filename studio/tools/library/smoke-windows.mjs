import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { chromium } from '@playwright/test'

const studio = fileURLToPath(new URL('../../', import.meta.url))
const runtime = join(studio, '.runtime', 'library')
const fixtures = join(runtime, 'fixtures')
const modules = join(studio, 'node_modules')
const pdfDir = join(modules, 'pdfjs-dist')
const epubDir = join(modules, 'foliate-js')
const run = await mkdtemp(join(runtime, 'smoke-'))

async function packageVersion(dir) {
  return JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')).version
}

async function smokeBrowser() {
  const pdf = await readFile(join(fixtures, 'fixture.pdf'))
  const epub = await readFile(join(fixtures, 'fixture.epub'))
  const assets = new Map([
    ['/fixture.pdf', [pdf, 'application/pdf']],
    ['/fixture.epub', [epub, 'application/epub+zip']],
  ])
  const server = createServer(async (request, response) => {
    const url = request.url
    try {
      if (url === '/') {
        response.writeHead(200, { 'Content-Type': 'text/html' })
        response.end('<!doctype html><meta charset="utf-8"><title>Windows P0 smoke</title>')
      } else if (assets.has(url)) {
        const [bytes, type] = assets.get(url)
        response.writeHead(200, { 'Content-Type': type })
        response.end(bytes)
      } else if (/^\/(?:foliate-js|pdfjs-dist)(?:\/[a-zA-Z0-9_-]+)*\/[a-zA-Z0-9_.-]+\.(?:js|mjs)$/.test(url)) {
        const bytes = await readFile(join(modules, url.slice(1)))
        response.writeHead(200, { 'Content-Type': 'text/javascript' })
        response.end(bytes)
      } else {
        response.writeHead(404).end()
      }
    } catch {
      response.writeHead(404).end()
    }
  })
  const listening = once(server, 'listening')
  server.listen(0, '127.0.0.1')
  await listening
  const origin = 'http://127.0.0.1:' + server.address().port

  let browser
  try {
    browser = await chromium.launch({ channel: 'chrome' })
    const page = await browser.newPage()
    const external = []
    await page.route('**/*', route => {
      if (new URL(route.request().url()).origin === origin) return route.continue()
      external.push(route.request().url())
      return route.abort()
    })
    await page.goto(origin)
    const pdfResult = await page.evaluate(async () => {
      const pdfjs = await import('/pdfjs-dist/build/pdf.mjs')
      pdfjs.GlobalWorkerOptions.workerSrc = '/pdfjs-dist/build/pdf.worker.mjs'
      const task = pdfjs.getDocument({ url: '/fixture.pdf', useSystemFonts: true })
      const pdf = await task.promise
      const pages = []
      try {
        for (let number = 1; number <= pdf.numPages; number++) {
          const page = await pdf.getPage(number)
          const text = (await page.getTextContent()).items.map(item => item.str).join(' ').trim()
          const viewport = page.getViewport({ scale: 1 })
          const canvas = document.createElement('canvas')
          canvas.width = viewport.width
          canvas.height = viewport.height
          const ctx = canvas.getContext('2d')
          await page.render({ canvas, viewport }).promise
          const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data
          let ink = 0
          for (let i = 0; i < pixels.length; i += 4) {
            if (pixels[i] < 235 || pixels[i + 1] < 235 || pixels[i + 2] < 235) ink++
          }
          pages.push({ number, text, width: canvas.width, height: canvas.height, ink,
            png: canvas.toDataURL('image/png').split(',')[1] })
        }
        return pages
      } finally {
        await task.destroy()
      }
    })
    assert.equal(pdfResult.length, 2)
    assert.match(pdfResult[0].text, /A precise quotation on the text layer\./)
    assert.equal(pdfResult[1].text, '')
    for (const result of pdfResult) {
      assert.equal(result.width, 360)
      assert.equal(result.height, 220)
      assert.ok(result.ink > 5000, 'Page raster must contain visible content')
      await writeFile(join(run, `pdf-page-${result.number}.png`), Buffer.from(result.png, 'base64'))
      delete result.png
    }

    const epubResult = await page.evaluate(async () => {
      const { makeBook } = await import('/foliate-js/view.js')
      const open = async () => {
        const book = await makeBook('/fixture.epub')
        const view = document.createElement('foliate-view')
        view.style.cssText = 'display:block;width:700px;height:500px'
        document.body.append(view)
        await view.open(book)
        return view
      }
      const quote = '精准定位引文'
      const first = await open()
      await first.goTo(1)
      const chapter = first.renderer.getContents().find(item => item.index === 1).doc
      const target = chapter.querySelector('#target')
      const range = chapter.createRange()
      range.setStart(target.firstChild, '𠮷起点：'.length)
      range.setEnd(target.lastChild, '引文'.length)
      if (range.toString() !== quote) throw new Error('Invalid fixture range')
      const cfi = first.getCFI(1, range)
      first.close()
      first.remove()

      const second = await open()
      try {
        await second.goTo(0)
        const resolved = await second.goTo(cfi)
        const rendered = second.renderer.getContents().find(item => item.index === resolved.index)
        const hit = resolved.anchor(rendered.doc)
        const selection = rendered.doc.defaultView.getSelection()
        selection.removeAllRanges()
        selection.addRange(hit)
        return { cfi, chapters: second.book.sections.length, section: resolved.index,
          quote: selection.toString(), paragraph: hit.commonAncestorContainer.textContent,
          previous: rendered.doc.querySelector('#target').previousElementSibling.textContent,
          next: rendered.doc.querySelector('#target').nextElementSibling.textContent }
      } finally {
        second.close()
      }
    })
    assert.equal(epubResult.chapters, 2)
    assert.equal(epubResult.section, 1)
    assert.match(epubResult.cfi, /^epubcfi\(.+!.+\)$/)
    assert.equal(epubResult.quote, '精准定位引文')
    assert.equal(epubResult.paragraph, '𠮷起点：精准定位引文，后文继续。')
    assert.equal(epubResult.previous, '上一段交代上下文。')
    assert.equal(epubResult.next, '下一段继续说明。')
    assert.deepEqual(external, [])
    return { chromium: browser.version(), pdf: { version: await packageVersion(pdfDir), pages: pdfResult },
      epub: { version: await packageVersion(epubDir), ...epubResult } }
  } finally {
    try {
      await browser?.close()
    } finally {
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    }
  }
}

async function smokeQmd() {
  const qmdCmd = execFileSync('where.exe', ['qmd.cmd'], { encoding: 'utf8' }).trim().split(/\r?\n/)[0]
  const qmdDir = join(dirname(qmdCmd), 'node_modules', '@tobilu', 'qmd')
  process.env.XDG_CACHE_HOME = join(run, 'qmd-cache')
  process.env.QMD_CONFIG_DIR = join(run, 'qmd-config')
  const { createStore } = await import(pathToFileURL(join(qmdDir, 'dist', 'index.js')).href)
  const collection = join(run, 'qmd-documents')
  const dbPath = join(run, 'qmd.sqlite')
  await mkdir(collection)
  const phrase = 'marzipan calibration ledger'
  await writeFile(join(collection, 'ledger.md'), `# Fixture ledger\n\n${phrase}\n`, 'utf8')
  await writeFile(join(collection, 'other.md'),
    '# Other fixture\n\n琥珀校准记录\n\n机械图纸用于检查钟摆。\n', 'utf8')
  const store = await createStore({ dbPath, config: { collections: {
    fixture: { path: collection, pattern: '**/*.md' },
  } } })
  try {
    await store.update()
  } finally {
    await store.close()
  }
  const reopened = await createStore({ dbPath })
  try {
    const hits = await reopened.searchLex(`"${phrase}"`, { collection: 'fixture' })
    assert.equal(hits.length, 1)
    const [hit] = hits
    assert.equal(hit.source, 'fts')
    assert.equal(hit.collectionName, 'fixture')
    assert.equal((await reopened.getDocumentBody(hit.filepath, { fromLine: 3, maxLines: 1 })).trim(), phrase)
    assert.equal((await reopened.searchLex('unfindabletoken', { collection: 'fixture' })).length, 0)
    const status = await reopened.getStatus()
    assert.equal(status.totalDocuments, 2)
    assert.equal(status.hasVectorIndex, false)
    assert.equal(status.needsEmbedding, 2)
    const chinese = await reopened.searchLex('琥珀校准记录', { collection: 'fixture' })
    const chineseSubstring = await reopened.searchLex('检查钟摆', { collection: 'fixture' })
    assert.equal(chinese.length, 1)
    return { version: await packageVersion(qmdDir), engine: hit.source,
      hits: hits.length, phrase, documents: status.totalDocuments, hasVectorIndex: status.hasVectorIndex,
      standaloneChineseHits: chinese.length, insideChineseRunHits: chineseSubstring.length }
  } finally {
    await reopened.close()
  }
}

const checks = await Promise.allSettled([smokeBrowser(), smokeQmd()])
const failures = checks.filter(check => check.status === 'rejected')
if (failures.length) throw new AggregateError(failures.map(check => check.reason), 'Windows P0 smoke failed')
const [{ value: browser }, { value: qmd }] = checks
const evidence = { platform: process.platform, node: process.version, ...browser, qmd }
await writeFile(join(run, 'result.json'), JSON.stringify(evidence, null, 2) + '\n')
console.log(JSON.stringify(evidence, null, 2))
console.log('Smoke artifacts: ' + run)
