import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { access, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { test, type TestContext } from 'node:test'
import { promisify } from 'node:util'
import type { ReadingBundle } from '../shared/types.js'
import { readingTools } from '../server/agent/reading-tools.js'
import { EvidenceIndex as CommissionEvidenceIndex } from '../server/commission/search.js'
import { createReadingSearchEngine, searchAllSources, verifyCitationInBundle } from '../server/reading-agent/search.js'
import { retrievalInfo } from '../server/retrieval/index.js'
import { offlineLlamaEnv, qmdCandidates } from '../server/retrieval/qmd.js'

const version = '1.0.0-rc.1'
const testRoot = resolve('.runtime/p7/retrieval')

async function portableFixture(t: TestContext) {
  await mkdir(testRoot, { recursive: true })
  const root = await mkdtemp(join(testRoot, 'case-'))
  const app = join(root, '程序')
  const extensions = join(root, '扩展')
  const directory = join(root, 'index')
  await mkdir(app)
  await mkdir(extensions)
  await mkdir(directory)
  const installed = join(extensions, 'qmd')
  const trustPath = join(app, 'qmd-trust.json')
  await writeFile(join(app, 'package.json'), JSON.stringify({ version }))
  const env = {
    ZHIMO_PORTABLE_ROOT: root,
    ZHIMO_DISABLE_QMD: undefined,
    XDG_CACHE_HOME: join(root, 'cache'),
    QMD_EMBED_MODEL: 'https://invalid.invalid/no-implicit-download.gguf',
  }
  const previous = Object.entries(env).map(([key]) => [key, process.env[key]] as const)
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  t.after(async () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    assert.ok(root.startsWith(testRoot + sep))
    await rm(root, { recursive: true, force: true, maxRetries: 4 })
  })
  return { root, app, extensions, installed, trustPath, directory }
}

const quote = '資本循環'
const passage = '🙂考察資本循環，以及商品形態。'
const source = { id: 'source', title: '原著', bookId: 'book', blocks: [
  { text: '这是相邻段落。' },
  { text: passage, page: 17, label: '第一章', ocr: true },
  { text: '商品价值。' },
] }
const bundle: ReadingBundle = {
  group: {
    id: 'group',
    title: '试读',
    description: '',
    sample: true,
    books: [{ id: 'book', title: '书', author: '作者' }],
    chapters: [{ id: 'chapter', title: '章', blocks: [
      { id: 'paragraph', kind: 'p', text: '背景。'.repeat(300) + '比较资本循环以及商品形态。', citations: ['cite'], terms: [] },
    ] }],
    concepts: [],
    citations: { cite: { id: 'cite', bookId: 'book', sourceId: source.id, block: 1, offset: 4, quote, label: '第一章' } },
  },
  sources: [source],
}

test('基础包的原著短词与长词、委托分词取证和 Agent 查阅保留真实出处', async t => {
  const { directory } = await portableFixture(t)
  assert.deepEqual(await retrievalInfo(), { mode: 'basic', status: 'missing' })
  const engine = createReadingSearchEngine()
  const input = { engine, bundle, dataDir: directory, zhVariant: true }
  const literal = await searchAllSources({ ...input, query: '资本循环' })
  assert.deepEqual(literal.map(hit => [hit.block, hit.from, hit.to, hit.matchText, hit.engine]), [[1, 4, 8, quote, 'search_engine']])
  const short = await searchAllSources({ ...input, query: '資' })
  assert.equal(short[0].matchText, '資')
  const segmented = await searchAllSources({ ...input, query: '资本循环 商品 货币', sourceId: 'source' })
  const [hit] = segmented
  assert.equal(hit.engine, 'search_engine')
  assert.equal(hit.block, 1)
  assert.equal(hit.page, 17)
  assert.equal(hit.ocr, true)
  assert.equal(passage.slice(hit.from, hit.to), hit.matchText)
  assert.deepEqual(hit.citedByIds, ['cite'])
  assert.equal(verifyCitationInBundle(bundle, {
    sourceId: hit.sourceId, bookId: hit.bookId, block: hit.block, offset: hit.from, quote: hit.matchText,
  }).verified, true)
  assert.deepEqual(await searchAllSources({ ...input, query: '资本循环 商品', bookId: 'other' }), [])

  const evidence = new CommissionEvidenceIndex(directory, source)
  assert.deepEqual(await evidence.search('資本循環 商品', 3), [1, 2])
  await assert.rejects(evidence.search('資本循環', 1, AbortSignal.abort()), { name: 'AbortError' })

  // Without a disk data directory the older Agent still performs segmented lookup.
  const agent = readingTools(bundle)
  const find = agent.tools.find(tool => tool.name === 'search_reader')!
  const result = await find.execute('lookup', { query: '资本循环 商品' }, undefined, undefined, undefined!)
  const [paragraph] = JSON.parse((result.content[0] as { text: string }).text)
  assert.equal(paragraph.blockId, 'paragraph')
  assert.equal(paragraph.references[0].citationId, 'cite')
  assert.match(paragraph.text, /资本循环以及商品/)
})

test('独立 QMD CPU 扩展真实装载、无模型词法检索、篡改拒绝和移除回退', {
  skip: process.platform !== 'win32' || process.arch !== 'x64',
  timeout: 120_000,
}, async t => {
  const { app, extensions, installed, trustPath, directory } = await portableFixture(t)
  const entry = join(installed, 'entry.mjs')
  await mkdir(installed)
  assert.deepEqual(await retrievalInfo(), { mode: 'basic', status: 'invalid' })

  // A variable URL also lets TypeScript check the test without declaring the ESM build script.
  const stageScript = new URL('../tools/release/qmd.mjs', import.meta.url).href
  const { stageQmd } = await import(stageScript)
  await stageQmd({ target: installed, trustPath, version })
  await assert.rejects(stageQmd({ target: installed, trustPath, version }), /empty directory/)
  const trust = JSON.parse(await readFile(trustPath, 'utf8')) as { version: string; files: Record<string, string> }
  assert.match(trust.files['entry.mjs'], /^[a-f0-9]{64}$/)
  assert.ok(Object.keys(trust.files).some(name => name.startsWith('node_modules/@node-llama-cpp/win-x64/')))
  assert.ok(Object.keys(trust.files).some(name => name.endsWith('/vec0.dll')))
  assert.ok(Object.keys(trust.files).every(name =>
    !/node_modules\/(?:@node-llama-cpp\/(?!win-x64\/)|better-sqlite3\/)/.test(name)))
  assert.deepEqual(await retrievalInfo(), { mode: 'qmd', status: 'ready', version: trust.version })

  const evidence = new CommissionEvidenceIndex(directory, {
    id: 'qmd-test',
    blocks: [{ text: 'uniquezebra: local indexing can find this occurrence.' }, { text: 'something unrelated' }],
  })
  assert.deepEqual(await evidence.searchHits('uniquezebra', 1), [{
    index: 0,
    engine: 'qmd',
    match: { from: 0, to: 11, text: 'uniquezebra' },
  }])
  const [cacheKey] = await readdir(directory)
  const db = new DatabaseSync(join(directory, cacheKey, 'fts.sqlite'), { readOnly: true })
  try {
    assert.equal(db.prepare("SELECT count(*) AS n FROM documents WHERE active=1").get()?.n, 1)
    assert.equal(db.prepare("SELECT count(*) AS n FROM content_vectors").get()?.n, 0)
  } finally {
    db.close()
  }
  const cpu = await promisify(execFile)(process.execPath, [
    '--input-type=module', '--eval', `
      import { getLlama, resolveModelFile } from './llama-offline.mjs'
      import assert from 'node:assert/strict'
      assert.throws(() => resolveModelFile('https://invalid.invalid/model.gguf'), /local model path/)
      const llama = await getLlama({ progressLogs: false })
      try { assert.equal(llama.gpu, false); console.log('CPU') } finally { await llama.dispose() }
    `,
  ], { cwd: installed, env: { ...offlineLlamaEnv, SystemRoot: process.env.SystemRoot, TEMP: directory, TMP: directory }, timeout: 15000 })
  assert.equal(cpu.stdout.trim(), 'CPU')

  if (process.env.ZHIMO_TEST_GGUF) {
    const previousModel = process.env.QMD_EMBED_MODEL!
    process.env.QMD_EMBED_MODEL = resolve(process.env.ZHIMO_TEST_GGUF)
    try {
      const result = await qmdCandidates({
        directory, id: 'vector-test', layer: 'papers', limit: 3,
        texts: [
          'The domesticated cat is a feline animal and likes to chase mice. '.repeat(20),
          'A telescope is an instrument for watching stars and planets in the night sky. '.repeat(17),
        ],
        query: 'Which pet catches rodents?', terms: ['rodents'],
      })
      assert.deepEqual(result?.lexical, [])
      assert.equal(result?.vector[0], 0, 'Local GGUF must retrieve the relevant passage without a lexical match')
    } finally { process.env.QMD_EMBED_MODEL = previousModel }
  }

  const original = await readFile(entry)
  const marker = join(directory, 'unverified-entry-loaded')
  await writeFile(entry, `
    import { writeFileSync } from 'node:fs';
    writeFileSync(${JSON.stringify(marker)}, 'loaded');
  `)
  assert.deepEqual(await retrievalInfo(), { mode: 'basic', status: 'invalid' })
  assert.equal((await evidence.searchHits('uniquezebra', 1))[0].engine, 'search_engine')
  await assert.rejects(access(marker), { code: 'ENOENT' })
  await writeFile(entry, original)

  const unexpected = join(installed, 'unexpected.cjs')
  await writeFile(unexpected, '')
  assert.deepEqual(await retrievalInfo(), { mode: 'basic', status: 'invalid' })
  await rm(unexpected)
  const invalidTrust = join(app, 'qmd-trust.json')
  const previous = await readFile(invalidTrust)
  await writeFile(invalidTrust, JSON.stringify({ ...JSON.parse(previous.toString()), appVersion: '0.0.0' }))
  assert.deepEqual(await retrievalInfo(), { mode: 'basic', status: 'invalid' })
  await writeFile(invalidTrust, previous)

  const modelRoot = join(extensions, 'qmd-models')
  await mkdir(modelRoot)
  const damagedModel = join(modelRoot, 'embeddinggemma-300M-Q8_0.gguf')
  await writeFile(damagedModel, 'corrupt weights')
  assert.equal((await evidence.searchHits('uniquezebra', 1))[0].engine, 'qmd')
  assert.equal(await readFile(damagedModel, 'utf8'), 'corrupt weights')
  // Pass the header check and fail inside the native model parser.
  const truncatedModel = Buffer.alloc(25)
  truncatedModel.write('GGUF')
  truncatedModel.writeUInt32LE(3, 4)
  await writeFile(damagedModel, truncatedModel)
  assert.equal((await evidence.searchHits('uniquezebra', 1))[0].engine, 'qmd')
  assert.deepEqual(await readFile(damagedModel), truncatedModel)

  process.env.ZHIMO_DISABLE_QMD = '1'
  assert.deepEqual(await retrievalInfo(), { mode: 'basic', status: 'disabled' })
  delete process.env.ZHIMO_DISABLE_QMD
  await rename(installed, join(extensions, 'qmd-removed'))
  assert.deepEqual(await retrievalInfo(), { mode: 'basic', status: 'missing' })
  assert.equal((await evidence.searchHits('uniquezebra', 1))[0].engine, 'search_engine')
})
