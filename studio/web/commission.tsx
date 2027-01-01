import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { ArrowLeft, ArrowUpRight, Cpu, Plus, Settings2, Upload } from 'lucide-react'
import { selectedOcrPages, serviceOrigin, type Commission, type CommissionAction, type CommissionDraft, type CommissionStage, type CommissionStatus } from '../shared/commission'
import { activeApiProfile, api, configured, messageOf } from './api'
import { commissionApi, createCommission, sendCommissionAction, uploadManuscript, type Commissions } from './commission-api'
import { draftOf, matchesDraft, useCommissionDraft } from './commission-draft'
import { ACCEPT_BOOKS, allowBookDrop, filesFromDrop, forgetUpload, interruptedUploads, queueFiles, rememberUpload, type CommissionSeed, type QueuedFile } from './commission-files'
import { MaterialList, needsOcr } from './commission-materials'
import { CommissionPlan, ResearchModes, researchModes } from './commission-plan'
import { ModelSwitch } from './model-switch'
import { CommissionCodex } from './commission-codex'
import { ResearchGaps, ResearchProgress } from './research-progress'
import { SettingsDialog, type SettingsProps } from './settings'
import { Dialog, Trouble } from './ui'
import './commission-draft.css'

export type CommissionScreen = { kind: 'list' } | { kind: 'task'; id: string; confirmCancel?: boolean } | { kind: 'new'; seed?: CommissionSeed }
const newDraftOf = (seed?: CommissionSeed, preferred?: CommissionSeed['codex']): CommissionDraft => ({
  title: '', question: seed?.question ?? '', mode: seed?.mode ?? 'light', selection: seed?.selection,
  codex: seed?.selection ? undefined : seed?.codex ?? preferred,
})
const statusLabels: Record<CommissionStatus, string> = {
  draft: '草稿', preparing: '准备中', needs_material: '待处理材料', needs_confirmation: '待确认',
  running: '研究中', paused: '已暂停', needs_review: '待核验', published: '已发布', cancelled: '已取消',
}
const stageLabels: Record<CommissionStage, string> = {
  inspect: '检查原著', ocr: '识别原页', outline: '拟定研究计划', evidence: '查阅原著与核对证据',
  write: '撰写正文', link: '整理概念与关系', verify: '审校正文与出处', publish: '整理成果',
}
function stageLabel(task: Commission) {
  return task.stage === 'evidence' && task.skill?.mode === 'deep' ? '通读、复读与整理证据' : stageLabels[task.stage]
}
const editableStatus = (task: Commission) => task.status === 'draft' || task.status === 'needs_material' ||
  (task.status === 'preparing' && task.stage === 'inspect')
export const readerHref = (id: string) => `#read/${encodeURIComponent(id)}`

export function CommissionDialog({ initial, library, settings, onClose, inline = false }: {
  initial: CommissionScreen; library: Commissions; settings: SettingsProps; onClose: () => void; inline?: boolean
}) {
  const [screen, setScreen] = useState(initial)
  const seed = initial.kind === 'new' ? initial.seed : undefined
  const [autoPlan, setAutoPlan] = useState(inline && !!seed?.files?.length)
  const batch = useRef<string[]>([])
  const preferred = inline ? undefined : settings.codex?.saved
  const [newDraft, setNewDraft] = useState(() => newDraftOf(seed, preferred))
  const [busy, setBusy] = useState('')
  const lock = useRef(false)
  const [failure, setFailure] = useState('')
  const [queued, setQueue] = useState<QueuedFile[]>([])
  const queue = useRef(queued)
  const importRun = useRef<AbortController>(undefined)
  const createIntent = useRef<{ operationId: string; values: CommissionDraft }>(undefined)
  const [importing, setImporting] = useState('')
  const [importFailure, setImportFailure] = useState('')
  const [settingsTab, setSettingsTab] = useState<'model' | 'ocr' | 'codex'>()
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [confirm, setConfirm] = useState<{ action: 'cancel' | 'discard'; draftRevision?: number } | undefined>(
    initial.kind === 'task' && initial.confirmCancel ? { action: 'cancel' } : undefined)
  const [leave, setLeave] = useState<{ next?: CommissionScreen }>()
  const created = useRef(seed?.onCreated)
  const newPicker = useRef<HTMLInputElement>(null)
  const id = screen.kind === 'task' ? screen.id : undefined
  const target = useRef(id)
  const task = id ? library.items.find(item => item.id === id) : undefined
  const editable = Boolean(task && editableStatus(task))
  const { upsert, refresh } = library
  const draft = useCommissionDraft(id, task, editable && confirm?.action !== 'discard', upsert)
  const form = draft.values ?? (task ? draftOf(task) : newDraft)
  const researchMode = form.mode
  const group = screen.kind === 'new' ? screen.seed : undefined
  const catalog = settings.models.value
  const model = catalog?.profiles.find(profile => profile.id === (form.selection?.profileId ?? catalog.defaultId))
  const main = model ?? (form.selection ? undefined : settings.main.value)
  const chosen = form.selection ?? (model && { profileId: model.id, thinking: model.defaultThinking })
  const activeApi = activeApiProfile(catalog)
  const needsChoice = Boolean(settings.codex && !inline && !form.codex && !form.selection)
  const apiAction = configured(activeApi) ? '使用 API · ' + activeApi?.model : '前往 API 设置'
  const modelReady = !!form.codex || (!needsChoice && configured(main))
  const ocr = settings.ocr.value
  const shared = catalog?.profiles.find(profile => profile.id === (ocr?.profileId || catalog.defaultId))
  const ocrModel = ocr?.mode === 'custom' ? ocr.custom : shared ?? (ocr?.profileId ? undefined : settings.main.value)
  const ocrReady = Boolean(ocr && ocr.mode !== 'off' && configured(ocrModel))
  const ocrAddress = serviceOrigin(ocrModel?.baseUrl)
  const orphaned = id ? interruptedUploads(id).filter(item => !queued.some(entry => entry.operationId === item.operationId)) : []

  useEffect(() => {
    if (!id) return
    const controller = new AbortController()
    api<Commission>(commissionApi(id), { signal: controller.signal })
      .then(item => { if (!controller.signal.aborted) upsert(item) })
      .catch(error => { if (!controller.signal.aborted) setFailure(messageOf(error)) })
    return () => controller.abort()
  }, [id, upsert, loadAttempt])

  async function run(label: string, job: () => Promise<void>, targetId = id) {
    if (lock.current) return false
    lock.current = true
    setFailure('')
    setBusy(label)
    try { await job(); return true }
    catch (error) {
      setFailure(messageOf(error))
      if (targetId) await api<Commission>(commissionApi(targetId)).then(upsert).catch(() => undefined)
      return false
    }
    finally { lock.current = false; setBusy('') }
  }
  function setQueued(files: QueuedFile[]) {
    queue.current = files
    setQueue(files)
  }

  function navigate(next: CommissionScreen) {
    setFailure('')
    setImportFailure('')
    setQueued([])
    target.current = next.kind === 'task' ? next.id : undefined
    createIntent.current = undefined
    setNewDraft(newDraftOf(next.kind === 'new' ? next.seed : undefined, preferred))
    created.current = next.kind === 'new' ? next.seed?.onCreated : undefined
    setScreen(next)
  }

  function setField(patch: Partial<CommissionDraft>) {
    if (task) draft.edit(task, patch)
    else setNewDraft(current => ({ ...current, ...patch }))
  }

  async function importFiles(fromGroup?: string, values = newDraft) {
    if (importRun.current || (!queue.current.length && !fromGroup)) return
    const controller = new AbortController()
    const { signal } = controller
    importRun.current = controller
    setImportFailure('')
    setImporting('正在准备本地草稿…')
    try {
      let taskId = target.current
      if (!taskId) {
        // The draft can accept further drops before the create receipt arrives.
        // On leave, retain this queue before navigate() clears it for the next job.
        let interrupted: QueuedFile[] | undefined
        signal.addEventListener('abort', () => { interrupted = queue.current }, { once: true })
        const intent = createIntent.current ??= { operationId: crypto.randomUUID(), values }
        const item = await createCommission(intent.values, intent.operationId, fromGroup)
        upsert(item)
        taskId = item.id
        for (const entry of interrupted ?? queue.current) rememberUpload(taskId, entry)
        if (signal.aborted) return
        target.current = taskId
        if (values !== intent.values) draft.edit(item, {
          ...values, title: values.title || item.title,
        })
        setScreen({ kind: 'task', id: taskId })
      }
      while (!signal.aborted && queue.current.length) {
        const entry = queue.current[0]
        rememberUpload(taskId, entry)
        setImporting(`正在导入 ${entry.file.name}`)
        const item = await uploadManuscript(taskId, entry.file, entry.operationId, entry.replace, signal)
        if (autoPlan && !signal.aborted) {
          const index = batch.current.length
          const book = item.materials[index]
          if (item.materials.length === index + 1 && book?.name === entry.file.name) batch.current.push(book.id)
          else setAutoPlan(false)
        }
        upsert(item)
        forgetUpload(taskId, entry)
        if (!signal.aborted) setQueued(queue.current.slice(1))
      }
      if (!signal.aborted) { created.current?.(); created.current = undefined }
    } catch (error) {
      if (!signal.aborted) setImportFailure(messageOf(error))
    } finally {
      if (importRun.current === controller) { importRun.current = undefined; setImporting('') }
    }
  }

  const importSeed = useEffectEvent(() => {
    if (!seed?.files?.length && !seed?.fromGroupId) return
    setQueued(queueFiles(seed.files ?? []))
    void importFiles(seed.fromGroupId)
  })
  useEffect(() => { importSeed() }, [])

  useEffect(() => {
    if (!queued.length) return
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [queued.length])

  function actions(entries: CommissionAction[], planVersion?: string, discardRevision?: number) {
    if (!id) return Promise.resolve(false)
    return run('正在更新委托…', async () => {
      for (const entry of entries) {
        const latest = library.find(id)
        if (!latest) throw new Error('此委托已移除。')
        if (planVersion !== undefined && latest.outlineVersion !== planVersion) throw new Error('研究计划已更新，请载入最新版本。')
        if (entry.action === 'discard' && discardRevision !== (latest.draftRevision ?? latest.revision)) {
          throw new Error('另一处已更新草稿，请核对最新内容后再丢弃。')
        }
        const response = await sendCommissionAction(latest, entry)
        if ('revision' in response) {
          if (response.status === 'cancelled') draft.forget(id)
          upsert(response)
        }
        else {
          draft.forget(id)
          for (const item of interruptedUploads(id)) forgetUpload(id, item)
          library.remove(id)
          navigate({ kind: 'list' })
        }
      }
    })
  }

  function propose(expectedRevision?: number) {
    if (!id || queue.current.length) return
    setAutoPlan(false)
    void run('正在保存草稿并请求拟纲…', async () => {
      if (!await draft.flush()) return
      const latest = library.find(id)
      if (!latest) throw new Error('此委托已移除。')
      if (expectedRevision !== undefined && latest.revision !== expectedRevision) {
        throw new Error('委托已更新，请核对材料后再拟纲。')
      }
      if (!matchesDraft(latest, form)) throw new Error('另一处已更新草稿，请核对最新内容后再拟纲。')
      const response = await sendCommissionAction(latest, { action: 'outline', question: latest.question,
        selection: latest.codex ? undefined : latest.selection ?? chosen, mode: latest.mode ?? researchMode })
      if ('revision' in response) upsert(response)
    })
  }

  const committed = Boolean(task?.materials.some(book => book.status === 'ready'))
  function upload(files: File[], replace?: string) {
    if (lock.current) return
    setAutoPlan(false)
    const entries = queueFiles(files, replace, orphaned)
    const taskId = target.current
    if (taskId) for (const entry of entries) rememberUpload(taskId, entry)
    if (screen.kind === 'list') navigate({ kind: 'new' })
    setQueued([...queue.current, ...entries])
    void importFiles(group?.fromGroupId, screen.kind === 'list' ? newDraftOf(undefined, preferred) : newDraft)
  }
  const drop = (event: React.DragEvent) => {
    const files = filesFromDrop(event)
    if (files.length && (screen.kind === 'new' || editable || screen.kind === 'list') && !busy) upload(files)
  }

  function finishLeave(next?: CommissionScreen) {
    importRun.current?.abort()
    importRun.current = undefined
    setImporting('')
    setLeave(undefined)
    if (next) navigate(next)
    else onClose()
  }
  function requestLeave(next?: CommissionScreen) {
    setAutoPlan(false)
    if (queue.current.length) setLeave({ next })
    else finishLeave(next)
  }
  async function close(next?: CommissionScreen) {
    // The event stream can publish cancellation before the action receipt arrives.
    if (lock.current && task?.status !== 'cancelled') return
    if (!await draft.flush()) return
    requestLeave(next)
  }
  const status = task?.status
  const outline = task?.outline
  const plan = status === 'needs_confirmation' ? outline : undefined
  const stage = task?.stage
  const working = status === 'preparing' || status === 'running' || status === 'paused' || status === 'needs_review'
  const preparingMaterials = stage === 'inspect' || stage === 'ocr'
  function chooseApi() {
    if (!activeApi || !configured(activeApi)) return setSettingsTab('model')
    setField({ codex: undefined, selection: { profileId: activeApi.id, thinking: activeApi.defaultThinking } })
  }
  const codexPicker = modelReady && (model || form.codex) ? <div className="commission-actions">
    <ModelSwitch label={form.codex ? 'Codex · ' + form.codex.model : model!.model}
      className="outline commission-model" catalog={catalog} refresh={settings.models.retry} disabled={Boolean(busy || importing)}
      settings={setSettingsTab} codex={form.codex} selection={form.codex ? undefined : chosen}
      chooseCodex={settings.codex || form.codex ? codex => setField({ codex, selection: undefined }) : undefined}
      chooseApi={selection => setField({ selection, codex: undefined })}>
      <Cpu size={15} /><span>{form.codex ? 'Codex · ' + form.codex.model : model!.model}</span>
    </ModelSwitch>
  </div> : <CommissionCodex key={id ?? 'new'} value={form.codex} disabled={Boolean(busy || importing)}
    choose={codex => {
      if (codex) setField({ codex, selection: undefined })
      else chooseApi()
    }} />
  const preciseProgress = task && task.total > 0 && (working || editable) && (preparingMaterials || !task.skill)
  const ocrPages = task?.materials.reduce((sum, book) => sum + selectedOcrPages(book).size, 0) ?? 0
  // Only the original, untouched, fully inspected batch may continue automatically.
  const afterInspection = useEffectEvent(() => {
    if (!autoPlan) return
    if (failure || importFailure || draft.failure || task?.error || ocrPages || status === 'needs_material') {
      setAutoPlan(false)
      return
    }
    if (!task || importing || busy || queued.length || draft.saving || (status === 'preparing' && stage === 'inspect')) return
    setAutoPlan(false)
    if (status !== 'draft' || !modelReady || orphaned.length || task.materials.length !== seed?.files?.length ||
      task.materials.some((book, index) => book.id !== batch.current[index] || book.status !== 'ready' || book.issues.length) ||
      !matchesDraft(task, { ...newDraftOf(seed), title: task.title })) return
    propose(task.revision)
  })
  useEffect(() => { afterInspection() }, [autoPlan, task, importing, busy, queued, draft.saving, failure, importFailure, draft.failure])
  useEffect(() => {
    if (inline && !busy && (status === 'running' || screen.kind === 'list')) onClose()
  }, [inline, status, busy, screen.kind, onClose])
  const content = <>
    <div className="commission-body" onDragOver={allowBookDrop} onDrop={drop}>
      {(busy || importing) && <p className="subtle" role="status">{busy || importing}</p>}
      {screen.kind === 'list' && <>
        <div className="commission-section-head"><button className="solid" disabled={Boolean(busy)} onClick={() => navigate({ kind: 'new' })}><Plus size={16} />新建书组</button>
          <p className="subtle">也可直接将原著拖到这里。</p></div>
        {library.issue && <Trouble retry={() => void refresh().catch(error => setFailure(messageOf(error)))}>{library.issue}</Trouble>}
        {!library.loaded && !library.issue && <p className="subtle" role="status">正在读取委托…</p>}
        {library.loaded && library.items.length === 0 && <p className="subtle">暂无委托。</p>}
        <ul className="commission-list">{library.items.map(item => <li key={item.id}>
          <div><strong>{item.outline?.title || item.title || '未命名书组'}</strong>
            <p className="subtle">{statusLabels[item.status]} · {item.materials.length} 份原著{item.mode ? ` · ${researchModes[item.mode].name}` : ''}
              {item.status === 'running' ? ` · ${stageLabel(item)}` : ''}{item.incomplete && ' · 有缺口'}</p></div>
          <div className="commission-actions"><button className="outline" disabled={Boolean(busy)} onClick={() => navigate({ kind: 'task', id: item.id })}>查看委托</button>
            {item.status === 'published' && <a className="quiet" href={readerHref(item.id)} onClick={onClose}>{item.format === 'report' ? '打开报告' : '打开读本'}<ArrowUpRight size={15} /></a>}</div>
        </li>)}</ul>
      </>}
      {screen.kind === 'new' && !autoPlan && <>
        <button className="quiet commission-back" disabled={Boolean(busy || importing)} onClick={() => void close({ kind: 'list' })}><ArrowLeft size={15} />全部委托</button>
        <div className="commission-fields">
          <label>书组名称（可选）<input value={form.title} maxLength={200} disabled={Boolean(importing)} onChange={event => setField({ title: event.target.value })} /></label>
          <label>想读懂什么？（可选）<textarea rows={2} maxLength={3000} value={form.question} disabled={Boolean(importing)} onChange={event => setField({ question: event.target.value })} /></label>
          <ResearchModes value={researchMode} onChange={mode => setField({ mode })} disabled={Boolean(importing)} />
          {codexPicker}
          <div className="commission-drop">
            <p className="subtle">选择或拖入 PDF、EPUB、HTML、Markdown、TXT，即可创建草稿并在本机检查书稿。</p>
            <input hidden ref={newPicker} type="file" accept={ACCEPT_BOOKS} multiple aria-label="选择原著文件" onChange={event => {
              const files = Array.from(event.currentTarget.files ?? [])
              event.currentTarget.value = ''
              if (files.length) upload(files)
            }} />
            <button type="button" className="outline" onClick={() => newPicker.current?.click()}><Upload size={15} />选择原著</button>
          </div>
          <div className="commission-actions">
            {!modelReady && <button type="button" className="outline" disabled={Boolean(importing)}
              onClick={chooseApi}><Settings2 size={15} />{apiAction}</button>}
            {!!group?.fromGroupId && !!importFailure && !queued.length && <button className="outline"
              onClick={() => void importFiles(group.fromGroupId)}>重试复制原著</button>}
          </div>
        </div>
      </>}
      {screen.kind === 'task' && <>
        {!inline && <button className="quiet commission-back" disabled={Boolean(busy)} onClick={() => void close({ kind: 'list' })}><ArrowLeft size={15} />全部委托</button>}
        {!task && !failure && <p className="subtle" role="status">正在读取委托…</p>}
      </>}
      {task && <>
        {!plan && <section className="commission-task">
          <div className="commission-section-head"><h3>{outline?.title || task.title || '未命名书组'}</h3>
            <span className="commission-tag">{statusLabels[task.status]}</span></div>
          {editable && !autoPlan && <div className="commission-fields commission-draft-name">
            <label>书组名称<input value={form.title} maxLength={200} disabled={Boolean(busy)} onChange={event => setField({ title: event.target.value })} /></label>
          </div>}
          <div className="commission-progress">
            {!editable && task.codex && <p className="subtle">本机 Codex · {task.codex.model} {task.codex.effort}</p>}
            {(working || preciseProgress) &&
              <div className="commission-section-head">
                <strong role={task.skill && status === 'running' ? 'status' : undefined}>{stageLabel(task)}</strong>
                {preciseProgress && <small>{task.completed} / {task.total}</small>}
              </div>}
            {preciseProgress && <progress max={task.total} value={task.completed}
              aria-label={stage === 'inspect' ? '原著检查进度' : stage === 'ocr' ? '原页识别进度' : '生成进度'} />}
            {task.detail && !(task.skill && status === 'running') && <p className="subtle" role="status">{task.detail}</p>}
            {task.error && <Trouble>{task.error}</Trouble>}
          </div>
          {task.incomplete && status === 'published' && <ResearchGaps gaps={task.gaps} />}
        </section>}
        {editable && !autoPlan && <MaterialList key={task.id} commission={task} editable busy={Boolean(busy || importing)} uploadDisabled={Boolean(busy)} onActions={actions} onFiles={upload}
          onOcr={() => setSettingsTab('ocr')} />}
        {editable && orphaned.length > 0 && <Trouble>上次有文件未收到上传回执。请核对已导入的书稿，并重新选择缺少的文件。
          <button className="quiet" onClick={() => {
            for (const item of orphaned) forgetUpload(task.id, item)
            setQueued([...queue.current])
          }}>已核对书稿</button>
        </Trouble>}
        {editable && !autoPlan && <section className="commission-section commission-fields" aria-label="拟定研究计划">
          <h3>{researchModes[researchMode].format}</h3>
          <ResearchModes value={researchMode} onChange={mode => setField({ mode })} disabled={Boolean(busy)} />
          {codexPicker}
          <label>想读懂什么？（可选）<textarea rows={2} maxLength={3000} value={form.question} disabled={Boolean(busy)} onChange={event => setField({ question: event.target.value })} /></label>
          <div className="commission-disclosure">
            <h4>拟纲时发送的材料</h4>
            <p>点击拟定研究计划后，会向主模型发送委托问题、书目信息和抽样原文。短篇可能整篇发送。</p>
            {form.codex ? <p>使用本机 Codex 账号与知墨专属项目，消耗所选模型的额度。</p> :
              modelReady && <p>主模型接口 <bdi>{serviceOrigin(main?.baseUrl) ?? '未知'}</bdi></p>}
            {ocrPages > 0 && <p>已选 {ocrPages} 页 OCR。未缓存的原页图像会发往识别接口{ocrReady && ocrAddress ? <> <bdi>{ocrAddress}</bdi></> : '（待配置）'}。</p>}
            <p>模型与 OCR 服务商可能对请求收费。</p>
          </div>
          {needsOcr(task) && !ocrReady && <div className="commission-actions"><p className="subtle">已选 OCR 页。请先配置识别服务。</p>
            <button className="outline" onClick={() => setSettingsTab('ocr')}>打开 OCR 设置</button></div>}
          <div className="commission-actions">
            {!modelReady && <button className="outline" disabled={Boolean(busy)} onClick={chooseApi}>
              <Settings2 size={15} />{apiAction}</button>}
            <button className="solid" disabled={Boolean(busy || importing) || queued.length > 0 || status !== 'draft' || !committed || !modelReady || (ocrPages > 0 && !ocrReady)}
              onClick={() => propose()}>拟定研究计划</button>
          </div>
        </section>}
        {plan && <CommissionPlan key={task.id} commission={{ ...task, outline: plan }} busy={Boolean(busy)}
          failure={failure} onCancel={() => setConfirm({ action: 'cancel' })}
          onAction={entry => actions([entry], task.outlineVersion)} />}
        {['running', 'paused', 'needs_review', 'published', 'cancelled'].includes(task.status) &&
          <ResearchProgress key={task.id} commission={task} />}
        {status === 'needs_review' && task.review && <section className="commission-section commission-review" aria-label="待核验草稿">
          <h3>第 {task.review.section + 1} 节待核验</h3>
          <p className="subtle">已自动修补 {task.review.autoRepairs} 次。手动重试只调用一次模型。接受缺口会保留「此处待核实」标记，撤下存疑的引文和关联。</p>
          <div className="commission-preview-text">{task.review.paragraphs.map((item, index) => <p key={index}>{item}</p>)}</div>
          <h4>待查线索</h4>
          {task.review.findings?.length ? task.review.findings.map((item, index) =>
            <details className="commission-finding" key={index}>
              <summary>{item.label}</summary>
              {item.excerpt && <p>待核对的表述「{item.excerpt}」</p>}
              <p>{item.reason}</p>
              {item.repairNote && <p>上次修补未通过。{item.repairNote}</p>}
            </details>) : <ul>{task.review.gaps.map((gap, index) => <li key={index}>{gap}</li>)}</ul>}
          <div className="commission-actions">
            <button className="outline" disabled={Boolean(busy)} onClick={() => actions([{ action: 'retry' }])}>仅重试此处</button>
            <button className="solid" disabled={Boolean(busy)} onClick={() => actions([{ action: 'accept' }])}>接受缺口并继续</button>
          </div>
        </section>}
        {!plan && <div className="commission-actions commission-footer">
          {(status === 'running' || status === 'preparing') && <button className="outline" disabled={Boolean(busy || importing)} onClick={async () => {
            if (await draft.flush()) void actions([{ action: 'pause' }])
          }}>暂停</button>}
          {status === 'paused' && <>
            {task.failedBooks?.length ? task.failedBooks.map(bookId => {
              const title = task.outline?.books.find(book => book.bookId === bookId)?.title ??
                task.materials.find(material => material.id === bookId)?.title
              return <div key={bookId} className="commission-actions">
                <strong>《{title}》</strong>
                <button className="solid" disabled={!!busy}
                  onClick={() => actions([{ action: 'retryResearchBook', bookId }])}>仅重试这本</button>
                {(task.skippedBooks?.length ?? 0) + 1 < (task.outline?.books.length ?? 0) &&
                  <button className="outline" disabled={!!busy}
                    onClick={() => actions([{ action: 'skipResearchBook', bookId }])}>跳过并标记缺口</button>}
              </div>
            }) : <button className="solid" disabled={Boolean(busy)} onClick={() => actions([{ action: 'resume' }])}>恢复委托</button>}
            {(task.stage === 'ocr' || task.stage === 'outline' || task.stage === 'evidence' || task.stage === 'publish') &&
              <button className="quiet" disabled={Boolean(busy)} onClick={() => actions([{ action: 'edit' }])}>返回编辑材料</button>}
          </>}
          {['preparing', 'running', 'paused', 'needs_confirmation', 'needs_review'].includes(task.status) && <button className="quiet" disabled={Boolean(busy || importing)} onClick={() => setConfirm({ action: 'cancel' })}>取消委托</button>}
          {status === 'cancelled' && <button className="outline" disabled={Boolean(busy)} onClick={() => actions([{ action: 'edit' }])}>恢复草稿</button>}
          {(editable || status === 'cancelled') && <button className="quiet" disabled={Boolean(busy || importing || draft.saving)} onClick={() =>
            setConfirm({ action: 'discard', draftRevision: task.draftRevision ?? task.revision })}>丢弃草稿</button>}
          {status === 'published' && <a className="solid" href={readerHref(task.id)} onClick={onClose}>{task.format === 'report' ? '打开报告' : '打开读本'}<ArrowUpRight size={16} /></a>}
        </div>}
        {!editable && task.materials.length > 0 && <details className="commission-material-details">
          <summary>原著与体检结果（{task.materials.length}）</summary>
          <MaterialList key={task.id} commission={task} editable={false} busy={Boolean(busy)} onActions={actions} onFiles={upload}
            onOcr={() => setSettingsTab('ocr')} />
        </details>}
      </>}
      {failure && !plan && <Trouble retry={id && !task ? () => { setFailure(''); setLoadAttempt(value => value + 1) } : undefined}>{failure}</Trouble>}
      {draft.failure && <Trouble>{draft.failure}<span className="commission-actions">
        <button className="quiet" onClick={() => void draft.flush()}>重试保存草稿</button>
        <button className="quiet" onClick={() => requestLeave()}>保留本页修改并离开</button>
        <button className="quiet" onClick={() => void draft.reload()}>放弃本页修改并载入最新草稿</button>
      </span></Trouble>}
      {draft.saving && <p className="subtle" role="status">正在保存草稿…</p>}
      {importFailure && <Trouble>{importFailure}</Trouble>}
      {queued.length > 0 && <div className="commission-upload-queue">
        <ul className="research-queue">{queued.map(({ file, operationId }) => <li key={operationId}>{file.name}</li>)}</ul>
        {!importing && <div className="commission-actions">
          <button className="outline" onClick={() => void importFiles(group?.fromGroupId)}>重试上传（{queued.length}）</button>
          <button className="quiet" onClick={() => {
            if (id) for (const item of queued) forgetUpload(id, item)
            setQueued([])
            setImportFailure('')
          }}>移除未上传文件</button>
        </div>}
      </div>}
    </div>
    {settingsTab && <SettingsDialog {...settings} initial={settingsTab} onClose={() => setSettingsTab(undefined)} />}
    {leave && <Dialog title="仍有文件未上传" className="commission-confirm" onClose={() => setLeave(undefined)}>
      <div className="commission-body"><p>已上传的书稿会继续体检。现在离开后，请重新选择剩余书稿。</p>
        <div className="commission-actions">
          <button className="outline" onClick={() => setLeave(undefined)}>继续导入</button>
          <button className="solid" onClick={() => finishLeave(leave.next)}>离开并稍后重选</button>
        </div>
      </div>
    </Dialog>}
    {confirm && <Dialog title={confirm.action === 'cancel' ? '取消委托' : '丢弃草稿'} className="commission-confirm" onClose={() => setConfirm(undefined)}>
      <div className="commission-body"><p>{confirm.action === 'cancel' ? '取消后可以从任务列表恢复为草稿。' : '草稿和已导入的本机副本将被移除。'}</p>
        <div className="commission-actions"><button className="outline" onClick={() => setConfirm(undefined)}>返回</button>
          <button className="solid" onClick={() => { actions([{ action: confirm.action }], undefined, confirm.draftRevision); setConfirm(undefined) }}>
            {confirm.action === 'cancel' ? '确认取消' : '确认丢弃'}</button></div>
      </div>
    </Dialog>}
  </>
  if (inline) return <section className="shelf-job" aria-label="书架委托">
    <div className="commission-section-head">
      <strong>{researchModes[researchMode].name} · {form.question || '由模型提炼主题'}</strong>
      <button className="quiet" disabled={!!busy} onClick={() => void close()}>收起委托</button>
    </div>
    {content}
  </section>
  return <Dialog title={screen.kind === 'new' ? '新建书组' : '编书委托'} className="commission-dialog" onClose={() => void close()}>
    {content}
  </Dialog>
}
