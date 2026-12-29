import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, mkdir, readFile, rm, writeFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { diagnostics } from '../server/system/index.js'

test('发行白名单拒绝个人资料、构建副本和外部路径', async () => {
  const { allowedSource } = await import(new URL('../tools/release/source.mjs', import.meta.url).href)
  for (const name of ['LICENSE', 'launcher/Launcher.cs','skills/deep-distillation/SKILL.md',
    'server/main.ts','public/ocr-test.png','docs/release/隐私说明.html','tools/release/source.mjs']) {
    assert.ok(allowedSource(name),name)
  }
  for (const name of ['../main.ts','web/.env.local','server/../hidden.ts','docs/examples/P5-notes.json',
    'server/.local/private.ts','tests/node_modules/private.ts','public/book.md','build/server/main.js',
    '资料/studio.sqlite3','./.runtime/test.ts','server/secret.pem','server/secret.key','tools/test.mjs']) {
    assert.equal(allowedSource(name),false,name)
  }
})

test('解压后校验中文文件名、原始字节及顶层目录，拒绝被替换的内容',async t => {
  const { archive, unpack } = await import(new URL('../tools/release/archive.mjs',import.meta.url).href)
  const work = await mkdtemp(join(tmpdir(),'zm-zip-'))
  t.after(()=>rm(work,{recursive:true,force:true}))
  const original = join(work,'source')
  await mkdir(join(original,'程序'),{recursive:true})
  const file = join(original,'程序','测试.txt')
  await writeFile(file,'A😀甲')
  const zip = join(work,'知墨.zip')
  await archive(original,zip,'知墨')
  const result = await unpack(zip,join(work,'output'),'知墨',original)
  assert.equal(result.count,1)
  assert.equal(result.bytes,Buffer.byteLength('A😀甲'))
  assert.equal(await readFile(join(work,'output','程序','测试.txt'),'utf8'),'A😀甲')
  await assert.rejects(unpack(zip,join(work,'wrong'),'其他',original),/Unexpected archive/)
  await writeFile(file,'篡改')
  await assert.rejects(unpack(zip,join(work,'changed'),'知墨',original),/mismatch/)
})

test('本地诊断仅含时间和事件代码，控制条数与轮转体积', async t => {
  const root = await mkdtemp(join(tmpdir(),'zm-log-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const log = diagnostics(root)
  log.record('started')
  const file = join(root,'logs','studio.log')
  await writeFile(file,Buffer.alloc(5*1024**2))
  for(let i=0;i<102;i++) log.record('request-failed')
  assert.equal(log.events().length,100)
  assert.equal((await stat(file+'.1')).size,5*1024**2)
  for(const line of (await readFile(file,'utf8')).trim().split('\n')) {
    const event = JSON.parse(line)
    assert.deepEqual(Object.keys(event),['time','code'])
    assert.equal(event.code,'request-failed')
  }
})
