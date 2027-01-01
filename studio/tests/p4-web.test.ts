import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium, expect } from '@playwright/test'
import react from '@vitejs/plugin-react'
import { createServer } from 'vite'
import type { Commission, CommissionAction, Material, Outline } from '../shared/commission.js'
import type { ResearchActivity, ResearchCoverage, ResearchMode, ResearchTask } from '../shared/research.js'
import { defaultAgentPreferences, type AgentRequest, type ModelProfile, type ReaderGroup, type SourcePage } from '../shared/types.js'
import { preferredResearchMode, requestsBookResearch } from '../web/commission-files.js'
import { reassignSource } from '../web/commission-plan.js'
import { localConcepts, relationships, topicConcepts } from '../web/graph-scope.js'

const studio = fileURLToPath(new URL('../', import.meta.url))
const model: ModelProfile = {
  id: 'p4-mock', name: '本地测试模型', model: 'fixture', baseUrl: 'http://127.0.0.1:1/v1',
  hasKey: false, contextWindow: 200_000, maxTokens: 4096, levels: {}, defaultThinking: 'off', supportsImages: false,
}
const gap = '第二部主著没有可核验的论据。'
const material = (id: string, title: string): Material => ({
  id, title, author: '', name: title + '.pdf', format: 'pdf', status: 'ready', pages: 2, characters: 500, issues: [], recognized: [],
})
const materials = [material('vol1', '主著上卷'), material('vol2', '主著下卷'), material('guide', '导读'), material('other', '第二部主著')]
const plan: Outline = {
  title: '合成读本', question: '比较证据',
  books: [
    { bookId: 'vol1', title: '两卷主著', role: '建立论证', sourceIds: ['vol1', 'vol2'], scope: 'full', auxiliaryIds: ['guide'] },
    { bookId: 'other', title: '第二部主著', role: '比较证据', sourceIds: ['other'], scope: 'unknown', auxiliaryIds: [] },
  ],
  sections: [
    { title: '论证', question: '解释两卷论证', bookIds: ['vol1'] },
    { title: '比较', question: '评估第二本', bookIds: ['vol1', 'other'] },
  ],
}
const quote = '仅供测试的原稿证据。'
const fixtureReader: ReaderGroup = {
  id: 'original', format: 'reader', title: '原有书组', description: '本地合成的读本。', sample: false,
  books: [{ id: 'vol1', title: '两卷主著', author: '甲' }, { id: 'other', title: '第二部主著', author: '乙' }],
  chapters: [
    { id: 'ch01', title: '论证主题', blocks: [{ id: 'p1', kind: 'p', text: '证据与原稿。', terms: [{ from: 0, to: 2, ids: ['e1', 'e2'] }, { from: 3, to: 5, ids: ['raw'] }], citations: ['p4-quote'] }] },
    { id: 'ch02', title: '核验主题', blocks: [{ id: 'p2', kind: 'p', text: '核验。', terms: [{ from: 0, to: 2, ids: ['verify'] }], citations: [] }] },
  ],
  concepts: [
    { id: 'e1', title: '证据', aliases: [], bookId: 'vol1', definition: '甲书的用法。', citations: ['p4-quote'],
      links: [{ to: 'raw', type: '来自', citations: ['p4-quote'], explanation: '原稿支持此处论点。', directed: true }] },
    { id: 'e2', title: '证据', aliases: [], bookId: 'other', definition: '乙书的用法。', citations: [], links: [] },
    { id: 'raw', title: '原稿', aliases: [], bookId: 'vol1', definition: '研读对象。', citations: [],
      links: [{ to: 'verify', type: '用于', directed: false }] },
    { id: 'verify', title: '核验', aliases: [], bookId: 'vol1', definition: '依据原稿检查。', citations: [], links: [] },
  ],
  citations: { 'p4-quote': { id: 'p4-quote', bookId: 'vol1', sourceId: 'vol2', label: '下卷，第 2 页', quote, offset: 0, block: 0 } },
}
const fixtureSource: SourcePage = { id: 'vol2', bookId: 'vol1', title: '主著下卷', start: 0, total: 1, blocks: [{ page: 2, text: quote }] }
const tasks: ResearchTask[] = [
  { id: 'reading', role: 'researcher', stage: 'evidence', label: '主稿《两卷主著》 通读 原文块 443 [0 起] 至 457 [至 60)', bookId: 'vol1', status: 'completed', attempts: 1, usage: 1800 },
  { id: 'again', role: 'rereader', stage: 'evidence', label: '复读论证段落', bookId: 'vol1', status: 'running', attempts: 2, usage: 600 },
]
const coverage: ResearchCoverage = { incomplete: true, gaps: [gap, '需要核查序言。', '《两卷主著》需要核查序言。'], books: [{
  bookId: 'vol1', title: '两卷主著', scope: 'excerpt', total: 1000, read: 900, reread: 240, excluded: 100,
  claims: 3, covered: 2, concepts: 4, gaps: ['需要核查序言。',
    '《两卷主著》第 101 段有 2 条候选命题缺少可核实的引文或归属。', '《两卷主著》第 7 段有 1 条候选命题缺少可核实的引文或归属。'],
}] }
const activity: ResearchActivity[] = [{ at: Date.UTC(2026, 0, 1), taskId: 'again', message: '从保存的段落继续复读', kind: 'retry' }]
const deepSkill = { name: 'deep-distillation', mode: 'deep', description: '此说明由技能服务提供。', version: 'fixture' } as const

test('当前书研究识别与普通问答隔离，主稿归属改动保持要点引用有效', () => {
  for (const message of ['请帮我研究这本书', '我想研究当前书组，生成一份研究报告', '基于这部原著写一份研究报告。', '新建研究委托来通读这套书', '帮我重度研究这本书', '把这本书全文通读一遍']) {
    assert.ok(requestsBookResearch(message), message)
  }
  for (const message of ['这本书讲了什么？', '请解释这本书的研究方法', '如何研究这本书？', '比较这几本书的观点', '这本书研究的是什么？']) {
    assert.equal(requestsBookResearch(message), false, message)
  }
  assert.equal(preferredResearchMode('帮我重度研究这本书'), 'deep')
  assert.equal(preferredResearchMode('把这本书全文通读一遍'), 'deep')
  assert.equal(preferredResearchMode('请帮我研究这本书'), undefined)
  const next = reassignSource(plan, 'vol1', { bookId: 'other', kind: 'auxiliary' }, { title: '主著上卷' })
  assert.deepEqual(next.books.map(book => book.bookId), ['vol2', 'other'])
  assert.deepEqual(next.sections[0].bookIds, ['vol2'])
  assert.deepEqual(next.books[1].auxiliaryIds, ['vol1'])
  assert.deepEqual([...new Set(next.books.flatMap(book => [...book.sourceIds!, ...book.auxiliaryIds!]))].sort(), ['guide', 'other', 'vol1', 'vol2'])
  const split = reassignSource(plan, 'vol2', undefined, { title: '主著下卷' })
  assert.deepEqual(split.sections[0].bookIds, ['vol1', 'vol2'])
  const links = relationships(fixtureReader.concepts)
  assert.deepEqual([...localConcepts('e1', 1, links)], ['e1', 'raw'])
  assert.deepEqual([...localConcepts('e1', 2, links)], ['e1', 'raw', 'verify'])
  assert.deepEqual([...topicConcepts(fixtureReader.chapters[0])], ['e1', 'e2', 'raw'])
})

test('P4 窄屏深度委托、仅一次确认、进度与草稿核验', { timeout: 80_000 }, async () => {
  const temp = await mkdtemp(join(tmpdir(), 'zhimo-p4-web-'))
  const frontend = createHttpServer()
  const vite = await createServer({ root: studio, configFile: false, plugins: [react()], cacheDir: join(temp, 'vite'),
    optimizeDeps: { include: ['@assistant-ui/react', '@xyflow/react', '@dagrejs/dagre', 'streamdown/core', 'diff'] },
    server: { middlewareMode: true, hmr: { server: frontend }, watch: null } })
  frontend.on('request', vite.middlewares)
  let browser
  try {
    frontend.listen(0, '127.0.0.1')
    await once(frontend, 'listening')
    const address = frontend.address()
    assert.ok(address && typeof address !== 'string')
    const base = `http://127.0.0.1:${address.port}`
    try { browser = await chromium.launch({ channel: 'chrome', headless: true }) }
    catch { browser = await chromium.launch({ headless: true }) }
    const page = await browser.newPage({ viewport: { width: 390, height: 780 } })
    page.setDefaultTimeout(10_000)
    let task: Commission | undefined
    let finalDraft = false
    const jobs = new Map<string, Commission>()
    let recorded = tasks
    const historyReads: number[] = []
    let groups = [fixtureReader, { ...fixtureReader, id: 'report', format: 'report' as const, title: '已有报告', concepts: [] }]
    const create: { question?: string; title?: string; mode?: ResearchMode; fromGroupId?: string; operationId: string;
      selection?: Commission['selection'] }[] = []
    const actions: (CommissionAction & { revision: number })[] = []
    const questions: AgentRequest[] = []
    const proposalQuestion = '基于全部原著比较译法和证据'
    const proposal = { id: 'proposal', role: 'assistant', text: '可以开展一次跨书精读。', research: { mode: 'deep', question: proposalQuestion } }
    const unexpected: string[] = []
    const errors: string[] = []
    const calls: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    function change(fields: Partial<Commission>) {
      assert.ok(task)
      task = { ...task, ...fields, revision: task.revision + 1 }
      jobs.set(task.id, task)
      return task
    }
    await page.route('**/*', async route => {
      const request = route.request()
      const { origin, pathname: path, searchParams } = new URL(request.url())
      if (origin !== base) return route.abort()
      if (!path.startsWith('/api/')) return route.continue()
      const method = request.method()
      calls.push(`${method} ${path}`)
      const json = (data: unknown) => route.fulfill({ json: data })
      const sse = (frames: unknown[]) => route.fulfill({ contentType: 'text/event-stream', body: frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') })
      if (path === '/api/health') return json({ app: 'zhimo-studio', commissions: true })
      if (path === '/api/reading-preferences') return json(method === 'PUT' ? request.postDataJSON() : { version: 1 })
      if (path === '/api/model') return json(model)
      if (path === '/api/models') return json({ defaultId: model.id, profiles: [model] })
      if (path === '/api/ocr') return json({ mode: 'off' })
      if (path === '/api/agent/preferences') return json(defaultAgentPreferences)
      if (method === 'GET' && path === '/api/agent/codex/selection') return json({})
      if (path === '/api/skills') return route.fulfill({ status: 503, json: { error: '技能目录暂时不可用。' } })
      if (path === '/api/groups') return json(groups.map(group => ({ ...group, chapters: group.chapters.map(({ id, title }) => ({ id, title })) })))
      if (path === '/api/groups/original/threads') return json(questions.length < 2 ? [] : [{
        id: 'test-session', title: '比较译法', messages: [{ id: 'old-user', role: 'user', text: questions[1].question }, proposal],
      }])
      if (path === '/api/groups/original') return json(fixtureReader)
      if (path === '/api/groups/deep') return json(groups.find(group => group.id === 'deep'))
      if (/^\/api\/groups\/[^/]+\/progress$/.test(path)) return json({ ok: true })
      if (path === '/api/groups/deep/sources/vol2') return json(fixtureSource)
      if (path === '/api/groups/deep/sources/vol2/pages/2') return route.fulfill({ contentType: 'image/png',
        body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/Q0AAAAASUVORK5CYII=', 'base64') })
      if (path === '/api/groups/original/agent') {
        questions.push(request.postDataJSON())
        return sse([{ type: 'start', threadId: 'test-session' },
          { type: 'done', message: questions.length === 1 ? { id: 'answer', role: 'assistant', text: '本地测试回复。' } : proposal }])
      }
      if (path === '/api/commissions/events') return sse([[...jobs.values()]])
      if (path === '/api/commissions' && method === 'GET') return json([...jobs.values()])
      if (path === '/api/commissions' && method === 'POST') {
        const input = request.postDataJSON() as typeof create[number]
        create.push(input)
        task = {
          id: finalDraft ? 'deep' : `draft-${create.length}`, mode: input.mode, format: input.mode === 'deep' ? 'reader' : 'report',
          title: input.title ?? '原有书组', question: input.question ?? '', selection: input.selection, materials: input.fromGroupId ? materials : [],
          status: 'draft', stage: 'inspect', revision: 0, draftRevision: 0, detail: '', completed: materials.length, total: materials.length, usage: 0,
        }
        jobs.set(task.id, task)
        return json(task)
      }
      if (path === `/api/commissions/${task?.id}`) return json(task)
      if (path === '/api/commissions/deep/tasks') {
        assert.equal(searchParams.get('view'), 'summary')
        const limit = Number(searchParams.get('limit'))
        historyReads.push(limit)
        const active = recorded.filter(task => ['running', 'paused', 'failed'].includes(task.status))
        const counts: Record<string, number> = {}
        for (const row of recorded) counts[row.status] = (counts[row.status] ?? 0) + 1
        return json({ total: recorded.length, active, counts, history: [...recorded].reverse().slice(0, limit), parents: {} })
      }
      if (path === '/api/commissions/deep/coverage') return json(coverage)
      if (path === '/api/commissions/deep/activity') {
        const earlier = Array.from({ length: 21 }, (_, i) => ({ ...activity[0], message: '历史活动第' + (i + 1) + '条', at: activity[0].at - i - 1 }))
        return json([...activity, ...earlier].slice(0, Number(searchParams.get('limit'))))
      }
      if (path === `/api/commissions/${task?.id}/actions`) {
        const action = request.postDataJSON() as typeof actions[number]
        actions.push(action)
        if (!task || (action.action === 'updateDraft'
          ? action.revision < (task.draftRevision ?? 0) || action.revision > task.revision
          : action.revision !== task.revision)) return route.fulfill({ status: 409, json: { error: '版本已更新。' } })
        switch (action.action) {
          case 'updateDraft': return json(change({ title: action.title, question: action.question, mode: action.mode, selection: action.selection,
            draftRevision: task.revision + 1 }))
          case 'outline': return json(change({ status: 'needs_confirmation', stage: 'outline', outline: { ...plan, question: action.question },
            outlineVersion: 'v1', selection: action.selection, estimatedMinutes: [10, 20], skill: deepSkill,
            planModel: { name: model.model, origin: 'http://127.0.0.1:1', thinking: action.selection?.thinking ?? 'off' },
            ocrSummary: { processed: 1, reused: 1 },
            completed: 4, total: 4, detail: '请确认研究主题和要点。' }))
          case 'updatePlan':
            assert.equal(action.outlineVersion, task?.outlineVersion)
            return json(change({ outline: action.outline, outlineVersion: 'v3' }))
          case 'confirm':
            assert.equal(action.outlineVersion, 'v3')
            return json(change({ status: 'running', stage: 'evidence', completed: 1, total: 2, usage: 2400 }))
          case 'pause': return json(change({ status: 'paused', detail: '已保存进度。' }))
          case 'resume': return json(change({ status: 'running', detail: '' }))
        }
      }
      unexpected.push(`${method} ${path}`)
      return route.fulfill({ status: 404, json: { error: '未知测试路由' } })
    })

    await page.goto(base)
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const newJob = page.getByRole('dialog', { name: '新建书组' })
    const commission = page.getByRole('dialog', { name: '编书委托' })
    const card = commission.getByRole('region', { name: '研究计划', exact: true })
    await expect(page.locator('.book-card').filter({ hasText: '已有报告' })).toContainText('研究报告')
    await expect(page.locator('.book-card').filter({ hasText: '原有书组' })).toContainText('综合读本')
    await button('新建书组').click()
    const modeCards = newJob.getByRole('group', { name: '研究方式' })
    await expect(modeCards.getByRole('radio', { name: '轻量研究' })).toBeChecked()
    await expect(modeCards.getByRole('radio', { name: '轻量研究' })).toHaveAccessibleDescription(/3–5 节带出处的研究报告/)
    await expect(modeCards.getByRole('radio', { name: '深度精读' })).toHaveAccessibleDescription(/通读你提供的全部正文.*主要论述.*词卡和关系图/)
    await expect(modeCards.locator('label > span > span')).toHaveCount(2)
    assert.equal(calls.includes('GET /api/skills'), false)
    await page.keyboard.press('Escape')
    assert.equal(create.length, 0)
    await button('用《原有书组》的原著新建委托').click()
    await expect(commission).toContainText('主著下卷.pdf')
    await expect(commission.getByRole('radio', { name: '轻量研究' })).toBeChecked()
    await page.keyboard.press('Escape')
    assert.equal(create.length, 1)
    await page.getByRole('link', { name: '打开《原有书组》' }).click()
    await button('打开精读 Agent').click()
    const side = page.getByLabel('精读 Agent', { exact: true })
    const composer = side.getByRole('textbox', { name: '给 Agent 的消息' })
    await composer.fill('/')
    await expect(page.getByRole('dialog', { name: '命令与技能' }).getByRole('button', { name: /^普通对话/ })).toBeVisible()
    await composer.press('Enter')
    await composer.fill('这本书的核心观点是什么？')
    await composer.press('Enter')
    await expect(side).toContainText('本地测试回复。')
    assert.equal(questions.length, 1)
    assert.equal(questions[0].research, undefined)
    assert.equal(create.length, 1)
    await composer.fill('/deep')
    await composer.press('Enter')
    await expect(side.getByRole('button', { name: '取消深度研究' })).toBeVisible()
    await composer.fill('把这本书全文通读一遍')
    await composer.press('Enter')
    await expect(commission.getByRole('radio', { name: '深度精读' })).toBeChecked()
    await page.keyboard.press('Escape')
    await composer.fill('/light')
    await composer.press('Enter')
    await expect(side.getByRole('button', { name: '取消轻量研究' })).toBeVisible()
    await side.getByRole('button', { name: '取消轻量研究' }).click()
    await composer.fill('请帮我研究这本书')
    await composer.press('Enter')
    await expect(commission).toContainText('原有书组')
    await expect(commission.getByRole('group', { name: '研究方式' })).toContainText('复读重点段落')
    await commission.getByRole('radio', { name: '轻量研究' }).focus()
    await page.keyboard.press('ArrowRight')
    await expect(commission.getByRole('radio', { name: '深度精读' })).toBeChecked()
    await page.keyboard.press('Escape')
    await expect(commission).toBeHidden()
    await composer.fill('能否比较几种译法，最好有全书对照？')
    await composer.press('Enter')
    const propose = button('用这组原著拟定重度研究计划')
    await expect(propose).toBeVisible()
    assert.equal(questions[1].research, undefined)
    await expect(newJob).toBeHidden()
    assert.equal(create.length, 3)
    await propose.click()
    await expect(commission.getByRole('radio', { name: '深度精读' })).toBeChecked()
    await expect(commission.getByLabel('想读懂什么？（可选）')).toHaveValue(proposalQuestion)
    await page.keyboard.press('Escape')
    await button('新会话').click()
    await button('历史会话').click()
    await side.getByRole('button', { name: /^比较译法/ }).click()
    await expect(propose).toBeVisible()
    finalDraft = true
    await propose.click()
    await expect(commission.getByLabel('想读懂什么？（可选）')).toHaveValue(proposalQuestion)
    await commission.getByLabel('想读懂什么？（可选）').fill('如何比较两部主著？')
    await expect(commission).toContainText('主著下卷.pdf')
    assert.equal(create.at(-1)?.fromGroupId, 'original')
    assert.equal(create.at(-1)?.mode, 'deep')
    assert.equal(create.at(-1)?.question, proposalQuestion)
    assert.equal(new Set(create.map(item => item.operationId)).size, 5)
    assert.equal(calls.some(call => call === 'POST /api/commissions/deep/books'), false)
    await expect(commission.getByRole('progressbar', { name: '原著检查进度' })).toHaveAttribute('value', '4')
    change({ status: 'preparing', stage: 'ocr', completed: 1, total: 4, skill: deepSkill })
    await expect(commission.getByRole('progressbar', { name: '原页识别进度' })).toHaveAttribute('value', '1')
    change({ status: 'draft', stage: 'inspect', completed: 4, total: 4, skill: undefined })
    await button('拟定研究计划').click()
    await expect(card).toContainText('10–20 分钟')
    await expect(card).toContainText('fixture')
    await expect(card).toContainText('OCR 缓存复用')
    await expect(card).toContainText('主稿：主著上卷.pdf、主著下卷.pdf')
    await expect(card).toContainText('附属材料：导读.pdf')
    await expect(commission.getByRole('progressbar')).toHaveCount(0)
    await expect(commission.getByText('请确认研究主题和要点。')).toHaveCount(0)
    await expect(card.getByLabel('调整研究要点（可选）')).toBeHidden()
    for (const width of [1330, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 780 : 900 })
      await expect(button('开始研究')).toBeInViewport()
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
    }
    assert.deepEqual(actions.filter(action => action.action !== 'updateDraft').map(action => action.action), ['outline'])
    await card.getByLabel('研究主题').fill('这一处编辑将过期')
    change({ outline: { ...plan, title: '另一窗口已更新' }, outlineVersion: 'v2' })
    await expect(card.getByRole('alert')).toContainText('另一处已更新计划')
    await expect(button('保存计划修改')).toBeDisabled()
    await button('载入最新计划').click()
    await expect(card).toContainText('另一窗口已更新')
    await card.getByText('直接编辑标题、要点与原著分工').click()
    await card.getByLabel('计划标题').fill('深度委托草稿')
    await card.getByRole('group', { name: '两卷主著' }).getByLabel('正文范围').selectOption('excerpt')
    await card.getByLabel('调整归属 导读.pdf').selectOption(JSON.stringify(['other', 'auxiliary']))
    await card.getByRole('group', { name: '要点 1' }).getByLabel('要点问题').fill('核验两卷论证')
    await expect(button('开始研究')).toBeDisabled()
    await button('保存计划修改').click()
    await expect(button('开始研究')).toBeEnabled()
    const saved = actions.find(action => action.action === 'updatePlan')
    assert.equal(saved?.outlineVersion, 'v2')
    assert.deepEqual(saved?.outline.books[1].auxiliaryIds, ['guide'])
    assert.equal(saved?.outline.books[0].scope, 'excerpt')
    assert.equal(saved?.outline.sections[0].question, '核验两卷论证')
    await button('开始研究').click()
    const assignments = commission.getByRole('region', { name: '研究分工' })
    await expect(assignments).toContainText('复读论证段落')
    await expect(commission.getByText(/需要核查序言。/)).toHaveCount(1)
    await expect(commission.getByText(gap, { exact: true })).toHaveCount(1)
    await expect(assignments).toContainText('已完成 1 项 · 进行中 1 项')
    assert.ok(historyReads.length && historyReads.every(limit => limit === 0))
    await assignments.getByText('查看分工记录').click()
    const record = assignments.locator('.research-task-list li').filter({ hasText: '通读第 443–457 段' })
    await expect(record).toContainText('主稿 · 两卷主著')
    assert.equal(historyReads.at(-1), 50)
    await expect(record).not.toContainText('原文块')
    assert.equal((await record.innerText()).split('两卷主著').length, 2)
    await assignments.getByText('查看分工记录').click()
    await expect(record).toHaveCount(0)
    await expect(commission.getByRole('progressbar', { name: '生成进度' })).toHaveCount(0)
    await expect(commission.getByRole('region', { name: '阅读覆盖' })).toContainText('复读 240 字符')
    await commission.getByText('有 3 条命题待核实', { exact: true }).click()
    const byPassage = commission.locator('.research-gap-group li')
    await expect(byPassage.first()).toBeVisible()
    await expect(byPassage).toHaveText(['第 7 段 · 1 条', '第 101 段 · 2 条'])
    await expect(commission.getByRole('progressbar', { name: '两卷主著通读覆盖' })).toHaveAttribute('max', '1000')
    recorded = [...recorded, { id: 'verify', role: 'reviewer', stage: 'verify', label: '审校第 1 节', status: 'running', attempts: 1, usage: 0 }]
    change({ stage: 'verify', completed: 1, total: 3 })
    await expect(commission.getByRole('status')).toContainText('审校正文与出处')
    await expect(assignments).toContainText('已完成 1 项 · 进行中 2 项')
    await expect(assignments).not.toContainText(/\d\s*\/\s*\d/)
    assert.equal(calls.some(call => call.endsWith('/activity')), false)
    await commission.getByText(/活动、恢复与用量/).click()
    await expect(commission).toContainText('从保存的段落继续复读')
    await expect(commission.getByText('历史活动第21条')).toHaveCount(0)
    await button('显示较早活动').click()
    await expect(commission.getByText('历史活动第21条')).toBeVisible()
    await button('收起较早活动').click()
    await expect(commission.getByText('历史活动第21条')).toHaveCount(0)
    await commission.getByText('各项尝试与用量').click()
    await expect(commission).toContainText('复读论证段落 · 2 次尝试 · 600 tokens')
    await button('暂停').click()
    await expect(commission).toContainText('从已保存的进度继续')
    await button('恢复委托').click()
    await expect(button('暂停')).toBeEnabled()
    assert.deepEqual(actions.filter(action => action.action !== 'updateDraft').map(action => action.action), ['outline', 'updatePlan', 'confirm', 'pause', 'resume'])
    const deepGroup = structuredClone(fixtureReader)
    deepGroup.topics = [{ question: '本节的依据还在吗？', chapterId: 'ch00', section: '导读',
      headingId: 'intro-head', argumentIds: [], hasGaps: true }]
    coverage.topics = deepGroup.topics
    deepGroup.chapters[0].id = 'ch00'
    deepGroup.chapters[0].title = '导读'
    deepGroup.chapters[0].blocks.unshift({ id: 'intro-head', kind: 'h3', text: '导读', terms: [], citations: [] })
    groups = [...groups, { ...deepGroup, id: 'deep', title: '深度委托草稿', incomplete: true, gaps: [gap] }]
    recorded = recorded.map(step => ({ ...step, status: 'completed' }))
    change({ status: 'published', stage: 'publish', title: '深度委托草稿', incomplete: true, gaps: [gap] })
    await expect(commission.getByRole('button', { name: '暂停' })).toHaveCount(0)
    await expect(assignments).toContainText('已完成 3 项')
    await expect(assignments).not.toContainText('进行中')
    await commission.getByText('研究要点与对应小节').click()
    await expect(commission.locator('.research-topics')).toContainText('未保留有据论证 · 本节有缺口')
    await page.keyboard.press('Escape')
    const notice = page.getByRole('complementary', { name: '成书通知' })
    await expect(notice).toContainText('草稿可读 · 有缺口')
    await notice.getByRole('link', { name: '打开读本' }).click()
    await expect(page.getByLabel('研究缺口')).toContainText(gap)
    const opening = page.locator('.reading-chapter').first()
    await expect(opening.getByRole('heading')).toHaveCount(1)
    await expect(opening.getByRole('heading')).toHaveText('导读')
    const place = opening.locator('[data-reading-block="intro-head"][data-chapter="ch00"]')
    await expect(place.locator('[data-reading-text]')).toHaveText('导读')
    await page.getByText('按研究要点查看正文').click()
    await button('本节的依据还在吗？').click()
    await expect(place).toBeFocused()

    await button('证据').click()
    const term = page.getByLabel('概念词卡')
    await expect(term).toContainText('同词辨析')
    await term.getByRole('button', { name: /两卷主著/ }).click()
    await expect(term).toContainText('甲书的用法')
    await page.keyboard.press('Escape')
    await button('概念索引').click()
    await button('关系图').click()
    const graph = page.getByRole('dialog', { name: '概念索引', exact: true })
    await expect(graph.locator('.graph-node')).toHaveCount(4)
    await graph.getByLabel('图谱范围').selectOption('topic')
    await expect(graph.locator('.graph-node')).toHaveCount(3)
    await graph.getByLabel('图谱范围').selectOption('local')
    await expect(graph.locator('.graph-node')).toHaveCount(2)
    await button('展开两层关系').click()
    await expect(graph.locator('.graph-node')).toHaveCount(3)
    await graph.getByLabel('关系依据', { exact: true }).selectOption({ label: '证据 → 原稿 · 来自' })
    const evidence = graph.getByRole('region', { name: '关系依据' })
    await expect(evidence).toContainText('原稿支持此处论点')
    await evidence.getByRole('button', { name: '下卷，第 2 页' }).click()
    await expect(page.locator('mark')).toHaveText(quote)
    await button('看原页').click()
    await expect(page.getByRole('img', { name: '原著第 2 页扫描图' })).toBeVisible()
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390)
    assert.deepEqual(unexpected, [])
    assert.deepEqual(errors, [])
  } finally {
    await browser?.close()
    await new Promise<void>(resolve => frontend.close(() => resolve()))
    await vite.close()
    await rm(temp, { recursive: true, force: true })
  }
})
