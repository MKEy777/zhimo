import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { DatabaseSync } from 'node:sqlite'
import { posix } from 'node:path'
import Fastify from 'fastify'
import yauzl from 'yauzl'
import type { Entry } from 'yauzl'
import type { TestContext } from 'node:test'
import type { DeepBookNote, ResearchArchive, ResearchDetail, ResearchIndex } from '../shared/archive.js'
import type { Citation, ReadingBundle } from '../shared/types.js'
import { sampleBundle } from '../server/sample.js'
import { registerReader } from '../server/reader.js'

const secretQuote = '未引用的私密摘录不应出现'
const privateRewrite = '这是读者私下改写的句子不应出现在导出里'
const quoteTail = '导出尾巴'
const claimText = '命题原文不应出现在索引里'
const conceptSentence = '独特句子用于索引断言。'

function withArchive(): ReadingBundle {
  const bundle = sampleBundle()
  bundle.group.format = 'reader'
  bundle.group.hasResearch = true
  const { help, boat, ask } = bundle.group.citations
  const longQuote = `短引文开头${'隐'.repeat(80)}${quoteTail}`
  const long: Citation = {
    id: 'long', bookId: 'xun', label: '劝学（节选） · 长引', sourceId: 'learning-xunzi',
    quote: longQuote, block: 0, offset: 0,
  }
  const secret: Citation = {
    id: 'secret', bookId: 'xun', label: '秘密出处', sourceId: 'learning-xunzi',
    quote: secretQuote, block: 0, offset: 0,
  }
  const book: DeepBookNote = {
    id: 'safe', kind: 'book', title: 'CON:../劝学笔记?', bookIds: ['xun'],
    related: ['concept-help'],
    locations: [{ chapterId: 'borrow', blockId: 'opening' }, { chapterId: 'borrow', blockId: 'means' }],
    sections: [{ title: '主张', lines: [
      { text: '学习要善于借助外物。', citations: ['help'], claimIds: ['c1'] },
      { text: '这一步还没写进正文。', citations: [], gap: true },
    ] }],
    steps: [
      { text: '先看手边有什么能用。', citations: ['help'], claimIds: ['c1'] },
      { text: '这一步还没写进正文。', citations: [], claimIds: ['c1'] },
    ],
    frameworks: [
      { name: '借力', text: '把过河换成自己的难题。', citations: ['boat'], claimIds: ['c1'] },
      { name: '重复', text: '学习要善于借助外物。', citations: ['help'], claimIds: ['c1'] },
    ],
  }
  const sameName: DeepBookNote = {
    id: 's/a/f/e', kind: 'book', title: 'CON:../劝学笔记?', bookIds: ['xun'],
    related: [], locations: [],
    sections: [{ title: '附注', lines: [{ text: '同名条目仅用于文件名。', citations: [] }] }],
    steps: [], frameworks: [],
  }
  const archive: ResearchArchive = {
    version: 1,
    claims: [{ id: 'c1', bookId: 'xun', core: true, citations: ['help'], proposition: claimText }],
    entries: [
      book,
      sameName,
      {
        id: 'concept-help', kind: 'concept', title: '善假于物', bookIds: ['xun'],
        related: ['safe', 'topic-ask'], senseIds: ['use'],
        locations: [{ chapterId: 'borrow', blockId: 'means' }],
        sections: [{ title: '含义', lines: [{ text: conceptSentence, citations: ['help'] }] }],
      },
      {
        id: 'topic-ask', kind: 'topic', title: '向谁请教', bookIds: ['xun', 'han'],
        related: ['concept-help'], findingIds: ['f1'],
        locations: [{ chapterId: 'teach', blockId: 'role' }],
        sections: ['对照', '共同原理与补充'].map(title => ({ title, lines: [
          { text: '借力和请教处理的是不同的卡点。', citations: ['help', 'ask'], findingId: 'f1' },
        ] })),
      },
      {
        id: 'summary', kind: 'overview', title: '研究总览', bookIds: ['xun', 'han'],
        related: [], locations: [],
        sections: [{ title: '贯穿问题', lines: [{ text: '自学为什么还要请教别人？', citations: ['long'] }] }],
      },
    ],
    findings: [{
      id: 'f1', left: 'c1', right: 'c2', leftRef: 'help', rightRef: 'ask', type: '延伸',
      explanation: '请教是借力的一种做法。', topicId: 'topic-ask', adopted: true,
    }],
    citations: { help, boat, ask, long, secret },
    coverage: {
      core: 1, complete: 1, written: 1, checked: 1, candidates: 2, processed: 1,
      findings: 1, bilateral: 1, unresolved: 0,
    },
  }
  bundle.researchArchive = archive
  return bundle
}

function boot(t: TestContext, bundles: ReadingBundle[]) {
  const db = new DatabaseSync(':memory:')
  const app = Fastify()
  t.after(async () => { await app.close(); db.close() })
  const reader = registerReader(app, db, bundles)
  return { app, reader }
}

function header(value: string | string[] | undefined) {
  return Array.isArray(value) ? value.join(',') : String(value ?? '')
}

function readZip(buffer: Buffer) {
  return new Promise<Map<string, string>>((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true }, (error, zip) => {
      if (error || !zip) return reject(error ?? new Error('无法读取压缩包'))
      const out = new Map<string, string>()
      const fail = (err: Error) => { zip.close(); reject(err) }
      zip.on('error', fail)
      zip.on('end', () => { zip.close(); resolve(out) })
      zip.on('entry', (entry: Entry) => {
        if (entry.fileName.endsWith('/')) {
          out.set(entry.fileName, '')
          zip.readEntry()
          return
        }
        zip.openReadStream(entry, (err, stream) => {
          if (err || !stream) return fail(err ?? new Error('无法读取压缩条目'))
          const chunks: Buffer[] = []
          stream.on('data', (chunk: Buffer) => chunks.push(chunk))
          stream.on('error', fail)
          stream.on('end', () => {
            out.set(entry.fileName, Buffer.concat(chunks).toString('utf8'))
            zip.readEntry()
          })
        })
      })
      zip.readEntry()
    })
  })
}

test('研究索引只给摘要，条目详情带回本条出处', async t => {
  const plain = sampleBundle()
  plain.group.id = 'plain'
  plain.group.title = '没有研究档案'
  const { app } = boot(t, [withArchive(), plain])
  const indexRes = await app.inject('/api/groups/learning/research')
  assert.equal(indexRes.statusCode, 200)
  const index = indexRes.json() as ResearchIndex
  assert.equal(index.version, 1)
  assert.equal(index.coverage.core, 1)
  assert.equal(index.coverage.written, 1)
  assert.equal(index.entries.length, 5)
  assert.equal(index.entries.some(entry => 'sections' in entry || 'locations' in entry), false)
  assert.deepEqual(index.entries.find(entry => entry.id === 'concept-help')?.senseIds, ['use'])
  assert.equal('senseIds' in (index.entries.find(entry => entry.id === 'safe') ?? {}), false)
  assert.deepEqual(index.entries.find(entry => entry.id === 'concept-help')?.related, ['safe', 'topic-ask'])
  assert.equal(index.findings[0]?.explanation, '请教是借力的一种做法。')
  const indexText = JSON.stringify(index)
  assert.equal(indexText.includes(claimText), false)
  assert.equal(indexText.includes(conceptSentence), false)
  assert.equal(indexText.includes('learning-xun'), false)

  const detailRes = await app.inject('/api/groups/learning/research/book/safe')
  assert.equal(detailRes.statusCode, 200)
  const detail = detailRes.json() as ResearchDetail & { entry: DeepBookNote }
  assert.equal(detail.entry.kind, 'book')
  assert.equal(detail.entry.steps[0]?.text, '先看手边有什么能用。')
  assert.equal(detail.entry.sections[0]?.lines[1]?.text, '这一步还没写进正文。')
  assert.equal(detail.citations.help?.quote, '君子生非异也，善假于物也。')
  assert.equal(detail.citations.help?.sourceId, 'learning-xunzi')
  assert.equal(detail.citations.boat?.quote, '假舟楫者，非能水也，而绝江河。')
  assert.equal(detail.citations.secret, undefined)
  assert.equal(detail.citations.ask, undefined)

  const concept = await app.inject('/api/groups/learning/research/concept/concept-help')
  assert.equal(concept.statusCode, 200)
  assert.equal(concept.json().entry.sections[0].lines[0].text, conceptSentence)
  assert.deepEqual(Object.keys(concept.json().citations), ['help'])

  const groups = (await app.inject('/api/groups')).json() as { id: string, hasResearch?: boolean }[]
  assert.equal(groups.find(group => group.id === 'learning')?.hasResearch, true)
  assert.equal(Object.hasOwn(groups.find(group => group.id === 'plain') ?? {}, 'hasResearch'), false)
})

test('研究导出按类型分目录，并可用参数下载单篇 Markdown', async t => {
  const { app, reader } = boot(t, [withArchive()])
  const opening = reader('learning')?.group.chapters[0]?.blocks[0]
  assert.ok(opening)
  opening.text = privateRewrite
  opening.edited = true

  const zipRes = await app.inject('/api/groups/learning/research/export')
  assert.equal(zipRes.statusCode, 200)
  assert.match(header(zipRes.headers['content-type']), /application\/zip/)
  assert.match(header(zipRes.headers['cache-control']), /no-store/)
  const disposition = header(zipRes.headers['content-disposition'])
  assert.match(disposition, /filename="research\.zip"/)
  const zipName = decodeURIComponent(disposition.match(/filename\*=UTF-8''([^;]+)/)?.[1] ?? '')
  assert.match(zipName, /研究资料\.zip$/)
  assert.equal(zipName.includes('/'), false)
  assert.equal(zipName.includes('..'), false)
  assert.equal(zipName.includes('？'), false)
  assert.equal(zipRes.rawPayload.subarray(0, 2).toString(), 'PK')

  const files = await readZip(zipRes.rawPayload)
  for (const dir of ['book/', 'concept/', 'topic/', 'overview/']) assert.ok(files.has(dir), dir)
  const names = [...files.keys()]
  assert.ok(names.includes('目录.md'))
  for (const name of names) {
    assert.equal(name.includes('\\'), false)
    assert.equal(name.split('/').includes('..'), false)
    assert.equal(name.includes(':'), false)
    assert.equal(name.includes('?'), false)
    if (name.endsWith('/')) assert.match(name, /^(book|concept|topic|overview)\/$/)
    else assert.match(name, /^(book|concept|topic|overview)\/[^/]+\.md$|^目录\.md$/)
  }
  assert.equal(names.some(name => /(^|\/)(con|prn|aux|nul|com\d|lpt\d)\.md$/i.test(name)), false)
  const bookFiles = names.filter(name => /^book\/.+\.md$/.test(name))
  assert.equal(bookFiles.length, 2)
  const duplicate = bookFiles.find(name => name.endsWith('-2.md'))
  assert.ok(duplicate)
  assert.match(files.get(duplicate) ?? '', /同名条目仅用于文件名/)
  const note = bookFiles.find(name => (files.get(name) ?? '').includes('论证步骤'))
  assert.ok(note)
  const noteText = files.get(note) ?? ''
  assert.match(noteText, /^# CON:\.\.\/劝学笔记\?/m)
  assert.match(noteText, /## 读本位置/)
  assert.doesNotMatch(noteText, /## 原文位置/)
  assert.match(noteText, /此段含个人改写，导出时不收录正文/)
  assert.match(noteText, /荀子把这种能力称为/)
  assert.match(noteText, /学习要善于借助外物。\[1\]/)
  assert.match(noteText, /1\. 劝学（节选） · 善假于物/)
  assert.match(noteText, /君子生非异也，善假于物也。/)
  assert.match(noteText, /假舟楫者，非能水也，而绝江河。/)
  assert.match(noteText, /先看手边有什么能用。\[1\]/)
  assert.match(noteText, /把过河换成自己的难题。\[1\]/)
  assert.match(noteText, /（尚待核实）这一步还没写进正文。/)
  assert.equal(noteText.split('学习要善于借助外物。').length - 1, 1)
  assert.equal(noteText.split('这一步还没写进正文。').length - 1, 1)
  assert.doesNotMatch(noteText, /### 重复/)
  assert.match(noteText, /\]\(\.\.\/concept\/[^)]+\.md\)/)

  const conceptName = names.find(name => name.startsWith('concept/') && name.endsWith('.md'))
  assert.ok(conceptName)
  const conceptText = files.get(conceptName) ?? ''
  const bookHref = conceptText.match(/\]\((\.\.\/book\/[^)]+\.md)\)/)?.[1]
  assert.ok(bookHref)
  assert.ok(files.has(bookHref.replace(/^\.\.\//, '')))
  assert.match(conceptText, new RegExp(conceptSentence.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))

  const catalog = files.get('目录.md') ?? ''
  assert.match(catalog, /^## 单书笔记$/m)
  assert.match(catalog, /\]\(book\/[^)]+\.md\)/)
  assert.match(catalog, /\]\(concept\/[^)]+\.md\)/)
  assert.match(catalog, /\]\(topic\/[^)]+\.md\)/)
  assert.match(catalog, /\]\(overview\/[^)]+\.md\)/)
  for (const href of catalog.matchAll(/\]\(([^)]+)\)/g)) assert.ok(files.has(href[1]), href[1])

  const topicName = names.find(name => name.startsWith('topic/') && name.endsWith('.md'))
  const topicText = files.get(topicName ?? '') ?? ''
  assert.match(topicText, /借力和请教处理的是不同的卡点。（已采纳）\[1\]\[2\]/)
  assert.equal(topicText.split('借力和请教处理的是不同的卡点。').length - 1, 1)
  assert.match(topicText, /1\. 劝学（节选） · 善假于物/)
  assert.match(topicText, /2\. 师说（节选） · 老师的职责/)
  assert.match(topicText, /师者，所以传道受业解惑也。/)

  const overview = names.find(name => name.startsWith('overview/') && name.endsWith('.md'))
  assert.match(files.get(overview ?? '') ?? '', /没有关联条目/)
  assert.match(files.get(overview ?? '') ?? '', /短引文开头/)
  assert.match(files.get(overview ?? '') ?? '', /…/)

  const markdown = names.filter(name => name.endsWith('.md')).map(name => files.get(name) ?? '').join('\n')
  assert.equal(markdown.includes(privateRewrite), false)
  assert.equal(markdown.includes(secretQuote), false)
  assert.equal(markdown.includes(quoteTail), false)
  assert.equal(markdown.includes('learning-xun'), false)
  assert.equal(markdown.includes('sourceId'), false)
  assert.match(markdown, /不含个人笔记、阅读进度和改写/)
  assert.doesNotMatch(markdown, /只含已发布研究的标题/)

  const single = await app.inject('/api/groups/learning/research/export?kind=concept&entryId=concept-help')
  assert.equal(single.statusCode, 200)
  assert.match(header(single.headers['content-type']), /text\/markdown/)
  const singleName = decodeURIComponent(header(single.headers['content-disposition']).match(/filename\*=UTF-8''([^;]+)/)?.[1] ?? '')
  assert.equal(singleName, conceptName.slice('concept/'.length))
  assert.equal(singleName.includes('/'), false)
  assert.notEqual(single.body, conceptText)
  assert.match(single.body, /独特句子用于索引断言。\[1\]/)
  assert.match(single.body, /^- 单书笔记 · CON:\.\.\/劝学笔记\?/m)
  assert.match(single.body, /^- 专题 · 向谁请教/m)
  assert.doesNotMatch(single.body, /\]\(/)
})

test('缺少档案或参数不完整时拒绝访问', async t => {
  const plain = sampleBundle()
  plain.group.id = 'plain'
  const broken = withArchive()
  broken.group.id = 'broken'
  ;(broken.researchArchive as { version: number }).version = 2
  const { app } = boot(t, [withArchive(), plain, broken])
  const expect = async (url: string, status: number, message: string) => {
    const res = await app.inject(url)
    assert.equal(res.statusCode, status, url)
    assert.equal(res.json().error, message)
  }
  await expect('/api/groups/missing/research', 404, '找不到这份阅读资料，请返回书架重试。')
  await expect('/api/groups/plain/research', 404, '这份阅读资料还没有研究档案。')
  await expect('/api/groups/broken/research', 404, '这份阅读资料的研究档案无法读取。')
  await expect('/api/groups/learning/research/book/concept-help', 404, '找不到这条研究资料。')
  await expect('/api/groups/learning/research/concept/missing', 404, '找不到这条研究资料。')
  await expect('/api/groups/learning/research/nope/concept-help', 400, '研究类型不正确。')
  await expect('/api/groups/learning/research/export?kind=concept', 400, '请同时提供研究类型和条目编号。')
  await expect('/api/groups/learning/research/export?entryId=concept-help', 400, '请同时提供研究类型和条目编号。')
  await expect('/api/groups/learning/research/export?kind=nope&entryId=concept-help', 400, '研究类型不正确。')
  await expect('/api/groups/learning/research/export?kind=book&entryId=concept-help', 404, '找不到这条研究资料。')
  await expect('/api/groups/plain/research/export', 404, '这份阅读资料还没有研究档案。')
  await expect('/api/groups/missing/research/concept/concept-help', 404, '找不到这份阅读资料，请返回书架重试。')
})

test('P9.10 批量导出在 Windows 下文件名唯一，生僻字、目录和互链可往返', async t => {
  const bundle = withArchive()
  const archive = bundle.researchArchive!
  // These IDs differ only after the filename cutoff. Other pairs differ by case.
  const ids = ['Page', 'page', ...Array.from({ length: 512 }, (_, i) => '导出'.repeat(12) + i)]
  archive.entries = ids.map((id, i) => ({
    id, kind: 'overview', title: i < 2 ? id : '卷'.repeat(39) + '𠀀论',
    bookIds: ['xun'], locations: [], related: [ids[(i + 1) % ids.length], ids[(i + ids.length - 1) % ids.length]],
    sections: [{ title: '核对', lines: [{ text: '编号 ' + i + '。', citations: ['help'] }] }],
  }))
  const { app } = boot(t, [bundle])
  const res = await app.inject('/api/groups/learning/research/export')
  assert.equal(res.statusCode, 200)
  const files = await readZip(res.rawPayload)
  const paths = [...files.keys()].filter(path => path.startsWith('overview/') && path.endsWith('.md'))
  assert.equal(paths.length, ids.length)
  assert.equal(new Set(paths.map(path => path.toUpperCase())).size, paths.length)
  const links = (path: string) => [...files.get(path)!.matchAll(/\]\(([^)]+\.md)\)/g)]
    .map(match => posix.join(posix.dirname(path), match[1]))
  const catalog = links('目录.md')
  assert.deepEqual(new Set(catalog), new Set(paths))
  for (const [i, path] of catalog.entries()) {
    assert.ok(!path.includes('�'))
    if (i >= 2) assert.ok(path.includes('𠀀'))
    assert.ok(files.get(path)!.includes('编号 ' + i + '。'))
    assert.deepEqual(links(path), [catalog[(i + 1) % ids.length], catalog[(i + ids.length - 1) % ids.length]])
  }
  const single = await app.inject('/api/groups/learning/research/export?kind=overview&entryId=' + encodeURIComponent(ids.at(-1)!))
  assert.equal(single.statusCode, 200)
  assert.ok(single.body.includes('编号 513。'))
})
