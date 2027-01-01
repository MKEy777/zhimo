import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { chromium, expect } from '@playwright/test'
import { sampleBundle } from '../../build/server/sample.js'
import { unprotectCredential } from '../../build/server/agent/credential.js'
import { arg, cleanRoot, sandbox, start, until } from './test-app.mjs'
import { lightReply } from '../library/research-fixture.mjs'
import { liveModel } from '../library/live-model.mjs'
import { readDuringResearch } from '../library/sample-reading.mjs'

const live = process.argv.includes('--live')
const candidate = cleanRoot()
const sample = sampleBundle()
const input = sample.sources.map((source,i) => ({ name: i ? '韩愈-师说.md':'荀子-劝学.txt',
  text:source.blocks.map(b=>b.text).join('\n\n') }))
assert.deepEqual(sample.sources.map(s=>s.id),['learning-xunzi','learning-han'])
const question = '自学与请教分别在什么时候有用？请比较两篇原文，说明练习和借助他人的关系。'

async function localModel(mode) {
  const { deepReply } = await import('../../tests/support/p4-wire.ts')
  const calls = []
  // Hold the first research reply until the second page has opened the sample.
  // This makes the notification test deterministic, even on a very fast PC.
  let gate
  const server = createServer(async (req, res) => {
    try {
      const body = []
      for await (const chunk of req) body.push(chunk)
      const { messages } = JSON.parse(Buffer.concat(body).toString())
      const user = messages.find(message => message.role === 'user').content
      const text = typeof user === 'string' ? user : user[0].text
      const probe = text.startsWith('连接测试')
      calls.push(probe ? 'probe' : 'research')
      if (gate) await gate.promise
      const reply = probe ? '好' : JSON.stringify(mode === 'deep'
        ? deepReply(JSON.parse(text)) : lightReply(JSON.parse(text), question))
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      for (const [delta, finish_reason] of [[{ role: 'assistant', content: reply }, null], [{}, 'stop']]) {
        res.write('data: ' + JSON.stringify({ id: 'local', model: 'local', choices: [{ index: 0, delta, finish_reason }] }) + '\n\n')
      }
      res.end('data: {"choices":[],"usage":{"prompt_tokens":20,"completion_tokens":5,"total_tokens":25}}\n\ndata: [DONE]\n\n')
    } catch { res.writeHead(400).end() }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    calls, url: 'http://127.0.0.1:' + server.address().port + '/v1',
    hold() { gate = Promise.withResolvers() },
    release() { gate?.resolve(); gate = undefined },
    close() { this.release(); server.close() },
  }
}

async function configure(dialog, fixture) {
  if (fixture) {
    await dialog.getByLabel('接口地址').fill(fixture.url)
    await dialog.getByLabel('模型名称').fill('local')
    await dialog.getByLabel('API 密钥').fill(randomUUID())
    return 'local'
  }
  assert.ok(live)
  const { selected, keyId, ciphertext } = liveModel()
  await dialog.getByLabel('接口地址').fill(selected.base_url)
  await dialog.getByLabel('模型名称').fill(selected.model)
  if (ciphertext) {
    const plain = await unprotectCredential(ciphertext, keyId, AbortSignal.timeout(12000))
    try { await dialog.getByLabel('API 密钥').fill(plain) }
    catch { throw Error('Unable to enter protected credential') }
  }
  return selected.model
}

async function removeTestKey(app) {
  const { profiles, defaultId } = await app.api('models')
  // Each exercise starts in a new copy of the package with one test profile.
  assert.equal(profiles.length, 1)
  const { hasKey, ...profile } = profiles[0]
  assert.equal(profile.id, defaultId)
  if (hasKey) {
    await app.api('models', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...profile, makeDefault: true, removeKey: true }),
    })
  }
  assert.equal((await app.api('model')).hasKey, false)
}

async function reopenOffline(browser, app, original) {
  assert.equal((await app.api('model')).hasKey, false)
  const path = 'groups/' + original.id
  const group = await app.api(path)
  assert.deepEqual(group.chapters, original.chapters)
  assert.deepEqual(group.citations, original.citations)
  for (const cite of Object.values(group.citations)) {
    const doc = await app.api(path + '/sources/' + encodeURIComponent(cite.sourceId) + '?at=' + cite.block)
    assert.equal(doc.bookId, cite.bookId)
    const block = doc.blocks[cite.block - doc.start]
    assert.ok(cite.quote && block.text.slice(cite.offset, cite.offset + cite.quote.length) === cite.quote)
  }
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' })
  const outgoing = []
  try {
    await page.route('**/*', route => {
      const url = new URL(route.request().url())
      if (url.origin === app.origin) return route.continue()
      outgoing.push(url.protocol)
      return route.abort()
    })
    await page.goto(app.origin + '/#read/' + encodeURIComponent(group.id))
    const refs = new Set(group.chapters.flatMap(chapter => chapter.blocks.flatMap(block => block.citations)))
    assert.ok(refs.size)
    let number = 0
    for (const id of refs) {
      const link = page.getByRole('button', { name: '核验引文 ' + (++number), exact: true }).first()
      await link.click({ timeout: 10000 })
      await expect(page.locator('.source-target mark')).toHaveText(group.citations[id].quote)
      await page.keyboard.press('Escape')
      await expect(link).toBeFocused()
    }
    assert.deepEqual(outgoing, [])
    return refs.size
  } finally { await page.close() }
}

async function exercise(mode, browser) {
  const deep = mode === 'deep'
  const root = await sandbox(candidate,deep?'外部原著':'沿用示例')
  let app, page, fixture, reading
  const clicks = []
  const requests = []
  const result = {mode, live}
  const step = name => { result[name] = Math.round(performance.now() - app.t); console.log(mode,name,result[name]) }
  try {
    if (!live) fixture = await localModel(mode)
    page = await browser.newPage({viewport:{width:1366,height:840}})
    page.setDefaultTimeout(30000)
    app = await start(root)
    const { origin, api } = app
    await page.route('**/*',route=>{
      const url = new URL(route.request().url())
      if (url.origin === origin) {
        if (url.pathname.endsWith('/actions')) clicks.push(route.request().postDataJSON().action)
        return route.continue()
      }
      requests.push(url.protocol)
      return route.abort()
    })
    const button = name => page.getByRole('button',{name,exact:true})
    const dialog = name => page.getByRole('dialog',{name,exact:true})
    await page.goto(origin)
    await button('新建书组').waitFor()
    step('shelfMs')
    const created = page.waitForResponse(r=>r.url()===origin+'/api/commissions' && r.request().method()==='POST')
    if (deep) {
      const transfer = await page.evaluateHandle(rows=>{
        const files = new DataTransfer()
        for (const row of rows) files.items.add(new File([row.text],row.name,{type:'text/plain'}))
        return files
      },input)
      await page.locator('.shelf-screen').dispatchEvent('drop',{dataTransfer:transfer})
      await transfer.dispose()
    } else await page.locator('.shelf-reresearch').first().click()
    const { id } = await (await created).json()
    const path = 'commissions/'+id
    const creation = dialog('编书委托')
    await until(async function inspected(){
      const task = await api(path)
      return task.status === 'draft' && task.materials.length === 2
    })
    step('inspectionMs')
    await creation.getByRole('radio',{name:deep?'深度精读':'轻量研究'}).check()
    await creation.getByLabel(/想读懂什么/).fill(question)
    await creation.getByRole('button',{name:'前往 API 设置'}).click()
    const quick = dialog('设置')
    result.model = await configure(quick, fixture)
    if (fixture) assert.deepEqual(fixture.calls, [])
    const probe = page.waitForResponse(response =>
      response.url() === origin + '/api/models/test' && response.request().method() === 'POST')
    await button('测试连接').click()
    const response = await probe
    if (!response.ok()) {
      // Only classify errors issued by Studio. Never log the request or credentials.
      const { error } = await response.json().catch(() => ({}))
      const reasons = ['HTTP 402', '限流', '额度不足', '拒绝访问', '未找到', '无法连接', '超时', '暂时不可用', '没有返回完整', '凭据']
      const reason = reasons.find(label => typeof error === 'string' && error.includes(label))
      throw Error(`模型测试 HTTP ${response.status()} ${reason ?? '连接测试失败'}`)
    }
    await expect(quick.getByRole('status')).toContainText('连接成功')
    await button('保存设置').click()
    await quick.waitFor({state:'hidden',timeout:30000})
    await creation.getByRole('button',{name:/使用 API · /}).click()
    step('configuredMs')
    await expect(creation.getByLabel(/想读懂什么/)).toHaveValue(question)
    if (fixture) assert.deepEqual(fixture.calls, ['probe'])
    // A click may still be flushing the draft. Poll only after the outline
    // command was acknowledged, otherwise the previous draft looks like a failure.
    const [outlined] = await Promise.all([
      page.waitForResponse(r => r.url() === origin + '/api/' + path + '/actions' &&
        r.request().method() === 'POST' && r.request().postDataJSON().action === 'outline'),
      button('拟定研究计划').click(),
    ])
    assert.ok(outlined.ok(), '拟纲请求 HTTP ' + outlined.status())
    const plan = dialog('编书委托').getByRole('region',{name:'研究计划'})
    await until(async function planReady() {
      const task = await api(path)
      if (task.status === 'needs_confirmation') return true
      if (task.status === 'preparing') return false
      if (/402|计费|额度不足/.test(task.error ?? '')) throw Error('HTTP 402')
      throw Error('拟纲中止，委托状态 ' + task.status)
    }, 180000, 300)
    await plan.getByLabel('研究主题').waitFor()
    step('planMs')
    const ready = await api(path)
    assert.equal(ready.mode,mode)
    assert.equal(ready.status,'needs_confirmation')
    assert.equal(ready.materials.length,2)
    const confirmation = page.waitForResponse(r=>r.url()===origin+'/api/'+path+'/actions' && r.request().method()==='POST'
      && r.request().postDataJSON().action==='confirm')
    const prior = new Set((await api(path+'/tasks')).map(t=>t.id))
    fixture?.hold()
    await button('开始研究').click()
    const running = await (await confirmation).json()
    assert.equal(running.status,'running')
    await until(async function workRecorded(){ return (await api(path+'/tasks')).some(t=>!prior.has(t.id)) },90000,150)
    step('runningMs')
    assert.deepEqual(clicks.filter(action => action !== 'updateDraft'),['outline','confirm'])
    assert.deepEqual(requests,[])
    await page.close()
    if (fixture) {
      reading = await readDuringResearch(browser, app, deep ? 390 : 1366)
      fixture.release()
    }
    let last
    const finished = await until(async function publication(){
      const state = await api(path)
      if (last !== state.stage) { last = state.stage; console.log(mode,state.status,last) }
      if (!['running','published'].includes(state.status)) {
        if (/402|计费/.test(state.error ?? '')) throw Error('HTTP 402')
        const reason = ['结果尚未确认', '没有可核实的正文出处', '正文缺少可核实的出处', '限流', '超时', '截断', '核验失败']
          .find(label => state.error?.includes(label))
        throw Error(mode + ' stopped: ' + state.status + ' / ' + state.stage + (reason ? ' / ' + reason : ''))
      }
      return state.status==='published' && state
    },3600000,2000)
    step('publishedMs')
    const group = await api('groups/'+finished.id)
    result.chapters = group.chapters.length
    result.citations = Object.keys(group.citations).length
    assert.ok(result.chapters>=1 && result.citations>=1)
    result.tasks = (await api(path+'/tasks')).length
    result.tokens = finished.usage
    result.gaps = finished.gaps?.length ?? 0
    if (fixture) result.modelRequests = fixture.calls.length
    if (reading) {
      result.sample = await reading.verify(finished.id)
      await reading.close()
    }
    assert.equal(group.format, deep ? 'reader' : 'report')
    if (!deep) assert.ok([3,4,5].includes(group.chapters.filter(row => row.id !== 'sources').length))
    await removeTestKey(app)
    await app.stop()
    app = await start(root)
    result.offlineBodyCitations = await reopenOffline(browser, app, group)
    if (fixture) assert.equal(fixture.calls.length, result.modelRequests)
    console.log(JSON.stringify(result))
    return result
  } finally {
    fixture?.close()
    await reading?.close().catch(()=>{})
    await page?.close().catch(()=>{})
    await app?.stop()
    await rm(dirname(root),{recursive:true,force:true,maxRetries:6,retryDelay:500})
  }
}

const browser = await chromium.launch({channel:'chrome',headless:true}).catch(()=>chromium.launch())
try {
  const modes = arg('mode') ? [arg('mode')] : ['light','deep']
  const results = []
  for (const mode of modes) {
    assert.ok(['light','deep'].includes(mode))
    try { results.push(await exercise(mode,browser)) }
    catch (error) {
      console.error(mode,error.message.split('\n').slice(0,4).join(' '))
      process.exitCode = 1
      if (live && /HTTP 402|计费|额度不足/.test(error.message)) break
    }
  }
  if (results.some(row=>row.runningMs>180000)) process.exitCode=1
} finally { await browser.close() }
