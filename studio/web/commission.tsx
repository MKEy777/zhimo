import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, ArrowUpRight, Cpu, Plus, Settings2, Upload } from 'lucide-react'
import type { Commission, CommissionAction, CommissionStage, CommissionStatus } from '../shared/commission'
import type { ResearchMode } from '../shared/research'
import type { ModelSelection } from '../shared/types'
import { api, configured, messageOf } from './api'
import { commissionApi, createCommission, sendCommissionAction, uploadManuscript, type Commissions } from './commission-api'
import { ACCEPT_BOOKS, allowBookDrop, filesFromDrop, type CommissionSeed } from './commission-files'
import { MaterialList, needsOcr } from './commission-materials'
import { CommissionPlan, ResearchModes, researchModes } from './commission-plan'
import { ModelPicker } from './model-picker'
import { thinkingLabels } from './model-profiles'
import { QuickModelDialog } from './quick-model'
import { ResearchGaps, ResearchProgress } from './research-progress'
import { SettingsDialog, type SettingsProps } from './settings'
import { Dialog, Trouble } from './ui'

export type CommissionScreen = { kind: 'list' } | { kind: 'task'; id: string } | { kind: 'new'; seed?: CommissionSeed }
type QueuedFile = { file: File; replace?: string }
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

export function CommissionDialog({ initial, library, settings, onClose }: {
  initial: CommissionScreen; library: Commissions; settings: SettingsProps; onClose: () => void
}) {
  const [screen, setScreen] = useState(initial)
  const seed = initial.kind === 'new' ? initial.seed : undefined
  const [question, setQuestion] = useState<string | undefined>(seed?.question)
  const [title, setTitle] = useState('')
  const [mode, setMode] = useState<ResearchMode | undefined>(seed?.mode)
  const [selection, setSelection] = useState<ModelSelection | undefined>(seed?.selection)
  const [busy, setBusy] = useState('')
  const lock = useRef(false)
  const [failure, setFailure] = useState('')
  const [queued, setQueued] = useState<QueuedFile[]>(() => seed?.files?.map(file => ({ file })) ?? [])
  const [settingsTab, setSettingsTab] = useState<'quick' | 'model' | 'ocr'>()
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [naming, setNaming] = useState(false)
  const [confirm, setConfirm] = useState<'cancel' | 'discard'>()
  const created = useRef(seed?.onCreated)
  const newPicker = useRef<HTMLInputElement>(null)
  const id = screen.kind === 'task' ? screen.id : undefined
  const task = id ? library.items.find(item => item.id === id) : undefined
  const researchMode = mode ?? task?.mode ?? 'light'
  const group = screen.kind === 'new' ? screen.seed : undefined
  const catalog = settings.models.value
  const model = catalog?.profiles.find(profile => profile.id === (selection || task?.selection)?.profileId)
    || catalog?.profiles.find(profile => profile.id === catalog.defaultId)
  const modelReady = configured(model || settings.main.value)
  const chosen = model ? (selection || task?.selection)?.profileId === model.id
    ? selection || task?.selection : { profileId: model.id, thinking: model.defaultThinking } : undefined
  const ocr = settings.ocr.value
  const shared = catalog?.profiles.find(profile => profile.id === (ocr?.profileId || catalog.defaultId))
  const ocrReady = ocr?.mode === 'custom' ? configured(ocr.custom) : ocr?.mode === 'shared' && configured(shared || settings.main.value)
  const { upsert, refresh } = library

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
  function navigate(next: CommissionScreen) {
    setFailure('')
    setQueued(next.kind === 'new' ? next.seed?.files?.map(file => ({ file })) ?? [] : [])
    setQuestion(next.kind === 'new' ? next.seed?.question : undefined)
    setTitle('')
    setSelection(next.kind === 'new' ? next.seed?.selection : undefined)
    setMode(next.kind === 'new' ? next.seed?.mode : undefined)
    created.current = next.kind === 'new' ? next.seed?.onCreated : undefined
    setNaming(false)
    setScreen(next)
  }
  function importFiles(files: QueuedFile[]) {
    if (lock.current) return
    void run(files.length ? '正在导入…' : '正在新建委托…', async () => {
      setQueued(files)
      let taskId = id
      if (!taskId) {
        const item = await createCommission(question ?? '', title, researchMode, group?.fromGroupId)
        taskId = item.id
        upsert(item)
        setScreen({ kind: 'task', id: taskId })
      }
      for (const [index, entry] of files.entries()) {
        setBusy(`正在导入 ${index + 1}/${files.length} · ${entry.file.name}`)
        upsert(await uploadManuscript(taskId, entry.file, entry.replace))
        setQueued(files.slice(index + 1))
      }
      created.current?.()
      created.current = undefined
    })
  }

  function actions(entries: CommissionAction[], planVersion?: string) {
    if (!id) return Promise.resolve(false)
    return run('正在更新委托…', async () => {
      for (const entry of entries) {
        const latest = library.find(id)
        if (!latest) throw new Error('此委托已移除。')
        if (planVersion !== undefined && latest.outlineVersion !== planVersion) throw new Error('研究计划已更新，请载入最新版本。')
        const response = await sendCommissionAction(latest, entry)
        if ('revision' in response) upsert(response)
        else { library.remove(id); navigate({ kind: 'list' }) }
        if (entry.action === 'revise' || entry.action === 'edit') setQuestion(undefined)
        if (entry.action === 'outline') setMode(undefined)
        if (entry.action === 'rename') setNaming(false)
      }
    })
  }
  const editable = Boolean(task && editableStatus(task))
  const committed = Boolean(task?.materials.some(book => book.status === 'ready'))
  const upload = (files: File[], replace?: string) => {
    const next = [...queued, ...files.map(file => ({ file, replace }))]
    if (screen.kind === 'new') setQueued(next)
    else if (screen.kind === 'list') navigate({ kind: 'new', seed: { files } })
    else importFiles(next)
  }
  const drop = (event: React.DragEvent) => {
    const files = filesFromDrop(event)
    if (files.length && (screen.kind === 'new' || editable || screen.kind === 'list') && !busy) upload(files)
  }
  const close = () => { if (!lock.current) onClose() }
  const status = task?.status
  const outline = task?.outline
  const plan = status === 'needs_confirmation' ? outline : undefined
  const stage = task?.stage
  const working = status === 'preparing' || status === 'running' || status === 'paused' || status === 'needs_review'
  const preparingMaterials = stage === 'inspect' || stage === 'ocr'
  const preciseProgress = task && task.total > 0 && (working || editable) && (preparingMaterials || !task.skill)
  const plannedProfile = catalog?.profiles.find(profile => profile.id === task?.selection?.profileId)
  const planModel = task?.selection
    ? `${plannedProfile?.name || '原研究模型'} · ${task.selection.thinking === 'off' ? '思考关闭' : `思考等级 ${thinkingLabels[task.selection.thinking]}`}`
    : settings.main.value?.model || '默认研究模型'
  return <Dialog title={screen.kind === 'new' ? '新建书组' : '编书委托'} className="commission-dialog" onClose={close}>
    <div className="commission-body" onDragOver={allowBookDrop} onDrop={drop}>
      {busy && <p className="subtle" role="status">{busy}</p>}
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
      {screen.kind === 'new' && <>
        <button className="quiet commission-back" disabled={Boolean(busy)} onClick={() => navigate({ kind: 'list' })}><ArrowLeft size={15} />全部委托</button>
        <form className="commission-fields" onSubmit={event => { event.preventDefault(); importFiles(queued) }}>
          <label>书组名称（可选）<input value={title} maxLength={200} disabled={Boolean(busy)} onChange={event => setTitle(event.target.value)} /></label>
          <label>想读懂什么？（可选）<textarea rows={2} maxLength={3000} value={question ?? ''} disabled={Boolean(busy)} onChange={event => setQuestion(event.target.value)} /></label>
          <ResearchModes value={researchMode} onChange={setMode} disabled={Boolean(busy)} />
          {group?.fromGroupId && <p className="subtle">将复制《{group.fromGroupTitle || '当前书组'}》的全部原著，创建独立委托。</p>}
          <div className="commission-drop">
            <p className="subtle">拖入 PDF、EPUB、HTML、Markdown 或 TXT。</p>
            <input hidden ref={newPicker} type="file" accept={ACCEPT_BOOKS} multiple aria-label="选择原著文件" onChange={event => {
              const files = Array.from(event.currentTarget.files ?? [])
              event.currentTarget.value = ''
              if (files.length) upload(files)
            }} />
            <button type="button" className="outline" disabled={Boolean(busy)} onClick={() => newPicker.current?.click()}><Upload size={15} />选择原著</button>
          </div>
          {queued.length > 0 && <ul className="research-queue">{queued.map(({ file }, index) => <li key={index}>
            <span>{file.name}</span><button type="button" className="quiet" aria-label={`移除原著 ${file.name}`}
              onClick={() => setQueued(current => current.filter((_, at) => at !== index))}>移除</button>
          </li>)}</ul>}
          <div className="commission-actions"><button className="solid" disabled={Boolean(busy)}>创建书组</button>
            {!modelReady && <button type="button" className="outline" disabled={Boolean(busy)}
              onClick={() => setSettingsTab('quick')}><Settings2 size={15} />配置主模型</button>}
            <p className="subtle">创建时将原著导入本机。拟定计划前，可以核对材料和模型。</p>
          </div>
        </form>
      </>}
      {screen.kind === 'task' && <>
        <button className="quiet commission-back" disabled={Boolean(busy)} onClick={() => navigate({ kind: 'list' })}><ArrowLeft size={15} />全部委托</button>
        {!task && !failure && <p className="subtle" role="status">正在读取委托…</p>}
      </>}
      {task && <>
        {!plan && <section className="commission-task">
          <div className="commission-section-head"><h3>{outline?.title || task.title || '未命名书组'}</h3>
            <span className="commission-tag">{statusLabels[task.status]}</span></div>
          {editable && (naming ? <form className="commission-actions commission-fields" onSubmit={event => {
            event.preventDefault()
            if (title.trim()) actions([{ action: 'rename', title: title.trim() }])
          }}>
            <label>书组名称<input value={title} maxLength={200} disabled={Boolean(busy)} onChange={event => setTitle(event.target.value)} required /></label>
            <button className="outline" disabled={Boolean(busy)}>保存名称</button>
            <button type="button" className="quiet" onClick={() => setNaming(false)}>取消</button>
          </form> : <button className="quiet" onClick={() => { setTitle(task.title); setNaming(true) }}>修改名称</button>)}
          <div className="commission-progress">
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
        {editable && <MaterialList key={task.id} commission={task} editable busy={Boolean(busy)} onActions={actions} onFiles={upload}
          onOcr={() => setSettingsTab('ocr')} />}
        {editable && <section className="commission-section commission-fields" aria-label="拟定研究计划">
          <h3>{researchModes[researchMode].format}</h3>
          <ResearchModes value={researchMode} onChange={setMode} disabled={Boolean(busy)} />
          <label>想读懂什么？（可选）<textarea rows={2} maxLength={3000} value={question ?? task.question} disabled={Boolean(busy)} onChange={event => setQuestion(event.target.value)} /></label>
          <div className="commission-data-scope">
            <p className="subtle">拟定计划会向所选模型发送委托问题、书目信息和用于抽样的原著正文。短篇可能整篇发送。</p>
            {modelReady && <p className="subtle">计划使用的接口：{(model || settings.main.value)?.baseUrl}</p>}
            {needsOcr(task) && <p className="subtle">选用 OCR 的原页图像会发送至已配置的识别服务。</p>}
          </div>
          {needsOcr(task) && !ocrReady && <div className="commission-actions"><p className="subtle">已选 OCR 页。请先配置识别服务。</p>
            <button className="outline" onClick={() => setSettingsTab('ocr')}>打开 OCR 设置</button></div>}
          <div className="commission-actions">
            <button className="outline" disabled={Boolean(busy)} onClick={() => {
              if (catalog?.profiles.some(configured)) setPickerOpen(true)
              else setSettingsTab('quick')
            }}>{modelReady ? <><Cpu size={15} />{model?.name || settings.main.value?.model}</>
              : <><Settings2 size={15} />配置主模型</>}</button>
            <button className="solid" disabled={Boolean(busy) || queued.length > 0 || status !== 'draft' || !committed || !modelReady || (needsOcr(task) && !ocrReady)}
              onClick={() => actions([{ action: 'outline', question: (question ?? task.question).trim(), selection: chosen, mode: researchMode }])}>拟定研究计划</button>
          </div>
        </section>}
        {plan && <CommissionPlan key={task.id} commission={{ ...task, outline: plan }} busy={Boolean(busy)} model={planModel}
          failure={failure} onCancel={() => setConfirm('cancel')}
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
          {(status === 'running' || status === 'preparing') && <button className="outline" disabled={Boolean(busy)} onClick={() => actions([{ action: 'pause' }])}>暂停</button>}
          {status === 'paused' && <>
            <button className="solid" disabled={Boolean(busy)} onClick={() => actions([{ action: 'resume' }])}>恢复委托</button>
            {(task.stage === 'ocr' || task.stage === 'outline' || task.stage === 'evidence' || task.stage === 'publish') &&
              <button className="quiet" disabled={Boolean(busy)} onClick={() => actions([{ action: 'edit' }])}>返回编辑材料</button>}
          </>}
          {['preparing', 'running', 'paused', 'needs_confirmation', 'needs_review'].includes(task.status) && <button className="quiet" disabled={Boolean(busy)} onClick={() => setConfirm('cancel')}>取消委托</button>}
          {status === 'cancelled' && <button className="outline" disabled={Boolean(busy)} onClick={() => actions([{ action: 'edit' }])}>恢复草稿</button>}
          {(editable || status === 'cancelled') && <button className="quiet" disabled={Boolean(busy)} onClick={() => setConfirm('discard')}>丢弃草稿</button>}
          {status === 'published' && <a className="solid" href={readerHref(task.id)} onClick={onClose}>{task.format === 'report' ? '打开报告' : '打开读本'}<ArrowUpRight size={16} /></a>}
        </div>}
        {!editable && task.materials.length > 0 && <details className="commission-material-details">
          <summary>原著与体检结果（{task.materials.length}）</summary>
          <MaterialList key={task.id} commission={task} editable={false} busy={Boolean(busy)} onActions={actions} onFiles={upload}
            onOcr={() => setSettingsTab('ocr')} />
        </details>}
      </>}
      {failure && !plan && <Trouble retry={id && !task ? () => { setFailure(''); setLoadAttempt(value => value + 1) } : undefined}>{failure}</Trouble>}
      {screen.kind === 'task' && !busy && queued.length > 0 && <div className="commission-actions">
        <button className="outline" onClick={() => importFiles(queued)}>重试上传（{queued.length}）</button>
        <button className="quiet" onClick={() => setQueued([])}>移除未上传文件</button>
      </div>}
    </div>
    {settingsTab && settingsTab !== 'quick' && <SettingsDialog {...settings} initial={settingsTab} onClose={() => setSettingsTab(undefined)} />}
    {settingsTab === 'quick' && <QuickModelDialog {...settings} onClose={() => setSettingsTab(undefined)} onAdvanced={() => setSettingsTab('model')} />}
    {pickerOpen && <ModelPicker catalog={catalog} selection={chosen} title="研究模型" applyLabel="使用此模型" onApply={setSelection}
      onSettings={() => setSettingsTab('model')} onClose={() => setPickerOpen(false)} />}
    {confirm && <Dialog title={confirm === 'cancel' ? '取消委托' : '丢弃草稿'} className="commission-confirm" onClose={() => setConfirm(undefined)}>
      <div className="commission-body"><p>{confirm === 'cancel' ? '取消后可以从任务列表恢复为草稿。' : '草稿和已导入的本机副本将被移除。'}</p>
        <div className="commission-actions"><button className="outline" onClick={() => setConfirm(undefined)}>返回</button>
          <button className="solid" onClick={() => { actions([{ action: confirm }]); setConfirm(undefined) }}>
            {confirm === 'cancel' ? '确认取消' : '确认丢弃'}</button></div>
      </div>
    </Dialog>}
  </Dialog>
}
