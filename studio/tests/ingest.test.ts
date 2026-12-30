import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { crc32, deflateRawSync } from 'node:zlib'
import { createCanvas, loadImage } from '@napi-rs/canvas'
import { EPUB } from 'foliate-js/epub.js'
import { JSDOM } from 'jsdom'
import { inspectBook, ocrBlocks, readIllustration, renderPage } from '../server/ingest/index.js'

async function fixture(t: TestContext, bytes: Buffer | string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'zhimo-ingest-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const filename = join(dir, 'stored-44e61a')
  await writeFile(filename, bytes)
  return filename
}

function pdf(rows: { content: string; corrupt?: boolean }[], pageLabels = '', declaredCount = rows.length): Buffer {
  const cmap = `/CIDInit /ProcSet findresource begin
12 dict begin begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
/CMapName /Fixture def /CMapType 2 def
1 begincodespacerange <00> <ff> endcodespacerange
7 beginbfchar
<41> <6211> <42> <4EEC> <43> <9605> <44> <8BFB> <45> <66F8> <46> <3002> <47> <E001>
endbfchar
endcmap CMapName currentdict /CMap defineresource pop end end`
  const stream = (value: string, attrs = '') => `<< /Length ${Buffer.byteLength(value, 'latin1')} ${attrs} >>\nstream\n${value}\nendstream`
  const objects = [
    `<< /Type /Catalog /Pages 2 0 R ${pageLabels} >>`,
    `<< /Type /Pages /Kids [${rows.map((_, i) => `${i * 2 + 7} 0 R`).join(' ')}] /Count ${declaredCount} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /ToUnicode 5 0 R >>',
    stream(cmap),
    stream('\x00\x00\x00\xff\x00\x00\xff\xff\xff\x00\x00\xff', '/Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8'),
  ]
  for (const [index, row] of rows.entries()) {
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 300]
 /Resources << /Font << /F 3 0 R /C 4 0 R >> /XObject << /Scan 6 0 R >> >>
 /Contents ${row.corrupt ? 999 : index * 2 + 8} 0 R >>`, stream(row.content))
  }
  const offsets = [0]
  let data = '%PDF-1.7\n%\xe2\xe3\xcf\xd3\n'
  for (const [index, object] of objects.entries()) {
    offsets.push(data.length)
    data += `${index + 1} 0 obj\n${object}\nendobj\n`
  }
  const xref = data.length
  data += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`
  for (const offset of offsets.slice(1)) data += `${String(offset).padStart(10, '0')} 00000 n \n`
  data += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(data, 'latin1')
}

type ZipFixture = { filename: string; text: string; binary?: Buffer; corrupt?: boolean; inflatedSize?: number }

function zip(entries: ZipFixture[]): Buffer {
  const local: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  let centralSize = 0
  for (const [index, { filename, text, corrupt, inflatedSize }] of entries.entries()) {
    const name = Buffer.from(filename)
    const content = entries[index].binary ?? Buffer.from(text)
    const zipped = index ? deflateRawSync(content) : content
    const size = inflatedSize ?? content.length
    const crc = corrupt ? (crc32(content) ^ 1) >>> 0 : crc32(content)
    const header = Buffer.alloc(30)
    header.writeUInt32LE(0x04034b50)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(0x800, 6)
    header.writeUInt16LE(index ? 8 : 0, 8)
    header.writeUInt32LE(crc, 14)
    header.writeUInt32LE(zipped.length, 18)
    header.writeUInt32LE(size, 22)
    header.writeUInt16LE(name.length, 26)
    const directory = Buffer.alloc(46)
    directory.writeUInt32LE(0x02014b50)
    directory.writeUInt16LE(20, 4)
    header.copy(directory, 6, 4, 30)
    directory.writeUInt32LE(offset, 42)
    local.push(header, name, zipped)
    central.push(directory, name)
    offset += header.length + name.length + zipped.length
    centralSize += directory.length + name.length
  }
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralSize, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, ...central, end])
}

const chapter = `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>篇名</title></head><body>
<h1 id="title">第一章</h1><p id="p">治学&#x20000;<em>宜勤</em><sup>①</sup>。</p>
<script>throw new Error('book script');</script><aside>① 学习的注释。</aside></body></html>`

const epubEntries: ZipFixture[] = [
  { filename: 'mimetype', text: 'application/epub+zip' },
  { filename: 'META-INF/container.xml', text: `<?xml version="1.0"?>
    <container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0">
    <rootfiles><rootfile full-path="Book/package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>` },
  { filename: 'Book/package.opf', text: `<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uuid">
    <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="uuid">test-fixture</dc:identifier>
    <dc:title>合成书</dc:title><dc:creator>测试作者</dc:creator></metadata>
    <manifest><item id="one" href="%E7%AC%AC%20%E4%B8%80.xhtml" media-type="application/xhtml+xml"/>
    <item id="two" href="second.xhtml" media-type="application/xhtml+xml"/></manifest>
    <spine><itemref idref="one"/><itemref idref="two" linear="no"/></spine></package>` },
  { filename: 'Book/第 一.xhtml', text: chapter },
  { filename: 'Book/second.xhtml', text: '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>附录保留。</p></body></html>' },
]

test('EPUB 插图按正文所在章节定位，只读包内图片并排除远程和文档链接', async t => {
  const png = createCanvas(3, 4).toBuffer('image/png')
  const entries = epubEntries.map(entry => entry.text !== chapter ? entry : {
    ...entry, text: chapter.replace('</body>', '<img src="https://example.org/skip.png"/><img src="图.png"/><img src="second.xhtml"/></body>'),
  })
  const path = await fixture(t, zip([...entries, { filename: 'Book/图.png', text: '', binary: png }]))
  const section = (await inspectBook(path, '图.epub')).blocks[0].href!
  const result = await readIllustration(path, section, 0)
  assert.equal(result.type, 'image/png')
  assert.deepEqual(Buffer.from(result.data), png)
  await assert.rejects(readIllustration(path, section, 1), /格式/)
  await assert.rejects(readIllustration(path, section, 2), /没有对应/)
})

test('PDF distinguishes short text, scan, blank, low quality, and an evidenced label gap', async (t) => {
  const file = await fixture(t, pdf([
    { content: 'BT /F 14 Tf 20 250 Td (OK.) Tj ET' },
    { content: 'q 200 0 0 300 0 0 cm /Scan Do Q' },
    { content: '1 1 1 rg 0 0 200 300 re f' },
    { content: 'BT /C 16 Tf 20 250 Td (GGGG) Tj ET' },
    { content: 'BT /C 16 Tf 20 250 Td (AB) Tj 0 -19 Td (CDEF) Tj ET' },
  ], '/PageLabels << /Nums [0 << /S /D >> 3 << /S /D /St 6 >>] >>'))
  const result = await inspectBook(file, '原稿.PDF')
  assert.equal(result.title, '原稿')
  assert.equal(result.format, 'pdf')
  assert.equal(result.pages, 5)
  assert.deepEqual(result.blocks.map(({ page, text }) => [page, text]), [[1, 'OK.'], [4, '\ue001\ue001\ue001\ue001'], [5, '我们阅读書。']])
  assert.deepEqual(result.issues.map(({ page, kind, decision }) => [page, kind, decision]), [
    [2, 'ocr', 'ocr'], [3, 'blank', 'skip'], [4, 'missing', undefined], [4, 'quality', undefined],
  ])
  assert.equal(new Set(result.issues.map(({ id }) => id)).size, result.issues.length)
  assert.deepEqual((await inspectBook(file, '原稿.PDF')).issues, result.issues)
})

test('original PDF pages render independently and page bounds and abort are enforced', async (t) => {
  const file = await fixture(t, pdf([{ content: 'q 200 0 0 300 0 0 cm /Scan Do Q' }, { content: '' }]))
  const page = await renderPage(file, 1)
  assert.deepEqual([...page.slice(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10])
  const image = await loadImage(Buffer.from(page))
  assert.equal(image.width, 500)
  assert.equal(image.height, 750)
  const context = createCanvas(image.width, image.height).getContext('2d')
  context.drawImage(image, 0, 0)
  assert.deepEqual([...context.getImageData(80, 80, 1, 1).data], [0, 0, 0, 255])
  const blank = await loadImage(Buffer.from(await renderPage(file, 2)))
  context.drawImage(blank, 0, 0)
  assert.deepEqual([...context.getImageData(80, 80, 1, 1).data], [255, 255, 255, 255])
  await assert.rejects(renderPage(file, 0), /页码/)
  await assert.rejects(renderPage(file, 3), /页码超出/)
  const abort = new AbortController()
  const pending = inspectBook(file, '书.pdf', abort.signal)
  abort.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  await assert.rejects(renderPage(file, 1, abort.signal), { name: 'AbortError' })
})

test('PDF tree recovery and broken page content surface omissions', async (t) => {
  const file = await fixture(t, pdf([
    { content: 'BT /F 14 Tf 20 250 Td (Readable.) Tj ET' },
    { content: 'q', corrupt: true },
  ], '', 3))
  const result = await inspectBook(file, '损坏.pdf')
  assert.equal(result.blocks[0].text, 'Readable.')
  assert.ok(result.issues.some((issue) => issue.kind === 'missing' && issue.id === 'pdf:structure'))
  assert.ok(result.issues.some((issue) => issue.kind === 'missing' && issue.page === 2))
})

test('EPUB preserves spine order, non-linear matter, chapter href and precise UTF-16 CFI', async (t) => {
  const file = await fixture(t, zip(epubEntries))
  const result = await inspectBook(file, '书.epub')
  assert.equal(result.title, '合成书')
  assert.equal(result.author, '测试作者')
  assert.equal(result.format, 'epub')
  assert.deepEqual(result.issues, [])
  assert.deepEqual(result.blocks.map(({ text, label, href }) => [text, label, href]), [
    ['第一章', '第一章', 'Book/第 一.xhtml'], ['治学𠀀宜勤①。', '第一章', 'Book/第 一.xhtml'],
    ['① 学习的注释。', '第一章', 'Book/第 一.xhtml'], ['附录保留。', '章节 2', 'Book/second.xhtml'],
  ])
  const window = new JSDOM().window
  const originalParser = globalThis.DOMParser
  globalThis.DOMParser = window.DOMParser
  const book = new EPUB({ loadBlob: async () => null, getSize: () => 1,
    loadText: async (href) => epubEntries.find(({ filename }) => filename === href)?.text ?? null })
  try {
    await book.init()
    const citation = book.resolveCFI(result.blocks[1].cfi!)
    const doc = await book.sections[citation.index].createDocument()
    assert.equal(citation.index, 0)
    assert.equal(citation.anchor(doc).toString(), '治学𠀀宜勤①。')
    assert.equal(citation.anchor(doc).startOffset, 0)
  } finally {
    book.destroy()
    globalThis.DOMParser = originalParser
    window.close()
  }
})

test('EPUB reports missing or corrupt chapters and rejects unsafe archives', async (t) => {
  const missing = await fixture(t, zip(epubEntries.slice(0, -1)))
  const result = await inspectBook(missing, '缺章.epub')
  assert.equal(result.blocks.length, 3)
  assert.deepEqual(result.issues.map(({ kind, decision }) => [kind, decision]), [['missing', undefined]])
  assert.match(result.issues[0].message, /second.xhtml/)

  const damaged = await fixture(t, zip(epubEntries.map((entry, index) => index === 4 ? { ...entry, corrupt: true } : entry)))
  const corrupt = await inspectBook(damaged, '校验.epub')
  assert.equal(corrupt.blocks.length, 3)
  assert.match(corrupt.issues[0].message, /完整性校验/)

  const traversal = await fixture(t, zip([...epubEntries, { filename: '../escape.txt', text: '合成数据' }]))
  await assert.rejects(inspectBook(traversal, '路径.epub'), /路径/)
  const bomb = await fixture(t, zip([...epubEntries, { filename: 'huge.txt', text: 'x', inflatedSize: 200 * 1024 * 1024 }]))
  await assert.rejects(inspectBook(bomb, '过大.epub'), /体积/)
})

test('HTML extracts headings, footnotes and Chinese visual wraps without fetching or running markup', async (t) => {
  const file = await fixture(t, `<html><head><title>文档题名</title><meta name="author" content="作者"></head>
  <body><h1>章节</h1><p>汉字断
   行<strong>𠀀&amp;内容</strong><sup>①</sup>。<br>显式换行</p>
   <aside id="fn1">① 原注。</aside><script>throw new Error('未执行')</script>
   <iframe src="https://invalid.invalid/book">忽略框架</iframe><p>正文尾。</p></body></html>`)
  const result = await inspectBook(file, '本地.HTM')
  assert.equal(result.format, 'html')
  assert.equal(result.title, '文档题名')
  assert.equal(result.author, '作者')
  assert.deepEqual(result.blocks.map(({ text, line }) => [text, line]), [
    ['章节', 2], ['汉字断行𠀀&内容①。\n显式换行', 2], ['① 原注。', 4], ['正文尾。', 5],
  ])
})

test('Markdown retains heading, Chinese prose, table and footnote with original lines', async (t) => {
  const file = await fixture(t, `# 读书

**求知**重在考
据𠀀。[^1]

| 项 | 说明 |
| --- | --- |
|甲|乙|

[^1]: 注释正文。

正文<script>throw 'ignored'</script>仍保留。
`)
  const result = await inspectBook(file, '本地.markdown')
  assert.equal(result.format, 'md')
  assert.equal(result.title, '读书')
  assert.deepEqual(result.blocks.map(({ text, line }) => [text, line]), [
    ['读书', 1], ['求知重在考据𠀀。[^1]', 3], ['项 | 说明', 6], ['甲 | 乙', 8], ['注释正文。', 10], ['正文仍保留。', 12],
  ])
})

test('TXT supports UTF-8, UTF-16, GB18030 and Big5 without changing characters', async (t) => {
  const utf8 = await fixture(t, '\ufeff第一章 合成标题\r\n\r\n𠀀字的原文。\r\n下一行。')
  const utf16 = await fixture(t, Buffer.from('\ufeff天地玄黄𠀀。', 'utf16le'))
  const gb = await fixture(t, Buffer.from('d1a7cfb0c8c3c8cbc0edbde2d6aacab6a3acd2b2c8c3b6c1d5dfc4dcb9bbb2e9d6a4d4adcec4a1a395328236', 'hex'))
  const big5 = await fixture(t, Buffer.from('aabec3d1bb50bec7b2dfa141a4e5a672afe0ab4fa673aed1c479aabaadecb74ea141a45dc5fdc5aaaaccac64c3d2a558b342a143', 'hex'))
  const result = await inspectBook(utf8, '文字.TXT')
  assert.equal(result.format, 'txt')
  assert.deepEqual(result.blocks.map(({ text, line }) => [text, line]), [['第一章 合成标题', 1], ['𠀀字的原文。\n下一行。', 3]])
  assert.equal((await inspectBook(utf16, '文字.txt')).blocks[0].text, '天地玄黄𠀀。')
  assert.equal((await inspectBook(gb, '文字.txt')).blocks[0].text, '学习让人理解知识，也让读者能够查证原文。𠀀')
  assert.equal((await inspectBook(big5, '文字.txt')).blocks[0].text, '知識與學習，文字能保存書籍的原意，也讓讀者查證出處。')
})

test('P9.10 32 页混排 PDF 交替出现正文、扫描、空白和乱码时保持原页号', async t => {
  const contents = [
    'BT /C 16 Tf 20 250 Td (ABCDEF) Tj ET',
    'q 200 0 0 300 0 0 cm /Scan Do Q',
    '1 1 1 rg 0 0 200 300 re f',
    'BT /C 16 Tf 20 250 Td (GGGG) Tj ET',
  ]
  const file = await fixture(t, pdf(Array.from({ length: 32 }, (_, i) => ({ content: contents[i % 4] }))))
  const result = await inspectBook(file, '混合排版.pdf')
  assert.equal(result.pages, 32)
  for (let page = 1; page <= 32; page += 4) {
    assert.equal(result.blocks.find(block => block.page === page)?.text, '我们阅读書。')
    for (const [i, kind] of ['ocr', 'blank', 'quality'].entries()) {
      assert.ok(result.issues.some(issue => issue.page === page + i + 1 && issue.kind === kind))
    }
  }
  assert.equal(new Set(result.issues.map(issue => issue.id)).size, result.issues.length)
})

test('P9.10 长 EPUB 的带空格路径、跨标签生僻字与组合音标保留不同原文位置', async t => {
  const count = 240
  const html = Array.from({ length: count }, (_, i) =>
    `<p id="n${i}">${i}段<em>𠀀</em><span>e&#x301;</span>。</p>`).join('')
  const items = epubEntries.map(entry => entry.text === chapter
    ? { ...entry, text: chapter.replace('</body>', html + '</body>') } : entry)
  const file = await fixture(t, zip(items))
  const result = await inspectBook(file, '书名 [第 一卷] 𠀀.epub')
  const paragraphs = result.blocks.filter(block => /^\d+段/u.test(block.text))
  assert.equal(paragraphs.length, count)
  assert.equal(new Set(paragraphs.map(p => p.cfi)).size, count)
  for (const [i, block] of paragraphs.entries()) {
    assert.equal(block.href, 'Book/第 一.xhtml')
    assert.equal(block.text, i + '段𠀀e\u0301。')
  }
})

test('P9.10 超长单段保留尾字，UTF-8 和 UTF-16 带 BOM 截断均明确拒绝', async t => {
  const body = '原文𠀀'.repeat(65536) + '尾字'
  const file = await fixture(t, body)
  assert.equal((await inspectBook(file, '原稿 𠀀.txt')).blocks.map(b => b.text).join(''), body)
  for (const codec of ['utf8', 'utf16le'] as const) {
    const broken = await fixture(t, Buffer.from('\ufeff正文𠀀', codec).subarray(0, -1))
    await assert.rejects(inspectBook(broken, '尾字截断.txt'), /编码|损坏/)
  }
})

test('invalid files fail with readable Chinese errors without creating partial text documents', async (t) => {
  const fake = await fixture(t, Buffer.from([0x89, 0, 0xff, 0x72]))
  await assert.rejects(inspectBook(fake, '错.pdf'), /有效的 PDF/)
  await assert.rejects(inspectBook(fake, '错.epub'), /压缩包/)
  await assert.rejects(inspectBook(fake, '错.txt'), /二进制/)
  await assert.rejects(inspectBook(fake, '错.exe'), /不支持/)
  const noText = await fixture(t, '<script>nothing()</script>')
  await assert.rejects(inspectBook(noText, '空.html'), /没有可读取的正文/)
})

test('OCR verifies an output and labels paragraph boundaries with the original page', () => {
  assert.deepEqual(ocrBlocks('```text\n第一段𠀀断\n行。\n\n[1] 保留脚注。\n```', 7), [
    { text: '第一段𠀀断行。', page: 7, ocr: true, label: '第 7 页（OCR）' },
    { text: '[1] 保留脚注。', page: 7, ocr: true, label: '第 7 页（OCR）' },
  ])
  for (const bad of ['', '   ', '[无文字]', '无可识别文本', '【无法识别】', '无法识别此页。',
    'Sorry, I cannot transcribe this page.', '{"error":"unavailable"}', '{"text":""}',
    '<html>failed</html>', 'HTTP 429 Too Many Requests', '\ufffd\ufffd\ufffd']) {
    assert.throws(() => ocrBlocks(bad, 7), /第 7 页.*OCR/)
  }
  assert.throws(() => ocrBlocks('正文', 1.1), /页码/)
  assert.equal(ocrBlocks('一', 1)[0].text, '一')
  assert.equal(ocrBlocks('1', 1)[0].text, '1')
})
