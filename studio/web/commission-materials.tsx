import { useEffect, useRef, useState } from 'react'
import { FileText, Upload } from 'lucide-react'
import { selectedOcrPages, type Commission, type CommissionAction, type Issue, type Material, type MaterialPreview } from '../shared/commission'
import { api, messageOf } from './api'
import { commissionApi } from './commission-api'
import { ACCEPT_BOOKS } from './commission-files'
import { SourceImage } from './source-image'
import { Dialog, Trouble } from './ui'

type Decide = Extract<CommissionAction, { action: 'decide' }>
type Decision = Decide['decision']
type Target = { book: Material; issue: Issue }
const issueLabels: Record<Issue['kind'], string> = {
  ocr: '需识别', quality: '文本质量', missing: '疑似缺页', blank: '空白', duplicate: '重复', invalid: '无法读取',
}
const bookLabels: Record<Material['status'], string> = { inspecting: '体检中', ready: '已体检', error: '读取失败', skipped: '已跳过' }
const decisionLabels: Record<Decision, string> = { ocr: '选用 OCR', keep: '保留', skip: '跳过' }

function canKeep(book: Material, issue: Issue) {
  switch (issue.kind) {
    case 'invalid': return false
    case 'quality': return book.characters > 0
    case 'ocr': return false
    default: return true
  }
}

export function needsOcr(commission: Commission) {
  return commission.materials.some(book => selectedOcrPages(book).size > 0)
}

export function MaterialList({ commission, editable, busy, uploadDisabled = busy, onActions, onFiles, onOcr }: {
  commission: Commission; editable: boolean; busy: boolean; uploadDisabled?: boolean
  onActions: (actions: CommissionAction[]) => void; onFiles: (files: File[], replace?: string) => void; onOcr: () => void
}) {
  const picker = useRef<HTMLInputElement>(null)
  const replace = useRef<string>(undefined)
  const [selected, setSelected] = useState<string[]>([])
  const [preview, setPreview] = useState<{ book: Material; page?: number }>()
  const targets = commission.materials.flatMap(book => book.issues.map(issue => ({ book, issue })))
  const keyOf = ({ book, issue }: Target) => JSON.stringify([book.id, issue.id])
  const batch = targets.filter(target => selected.includes(keyOf(target)))
  const decide = ({ book, issue }: Target, decision: Decision): Decide =>
    ({ action: 'decide', bookId: book.id, issueId: issue.id, decision })
  const chooseFiles = (bookId?: string) => {
    replace.current = bookId
    if (picker.current) { picker.current.multiple = !bookId; picker.current.click() }
  }
  const ocr = ({ book, issue }: Target) => book.format.toLowerCase() === 'pdf' && Boolean(issue.page) &&
    (issue.kind === 'ocr' || issue.kind === 'quality')
  return <section className="commission-section" aria-label="导入体检">
    <div className="commission-section-head"><h3>导入体检</h3>{editable && <button type="button" className="outline" disabled={uploadDisabled} onClick={() => chooseFiles()}><Upload size={15} />选择原著</button>}</div>
    <input hidden type="file" aria-label="选择原著文件" accept={ACCEPT_BOOKS} multiple ref={picker} onChange={event => {
      const files = Array.from(event.currentTarget.files ?? [])
      event.currentTarget.value = ''
      if (files.length) onFiles(files, replace.current)
    }} />
    {commission.materials.length === 0 && <p className="commission-drop subtle">拖入 PDF、EPUB、HTML、Markdown 或 TXT，可一次导入多部原著。</p>}
    {editable && targets.length > 1 && <div className="commission-batch">
      <label><input type="checkbox" disabled={busy} checked={batch.length === targets.length} onChange={event => setSelected(event.target.checked ? targets.map(keyOf) : [])} />全选体检项</label>
      <button className="quiet" disabled={busy || !batch.length || !batch.every(ocr)} onClick={() => onActions(batch.map(item => decide(item, 'ocr')))}>批量选用 OCR</button>
      <button className="quiet" disabled={busy || !batch.length || !batch.every(({ book, issue }) => canKeep(book, issue))} onClick={() => onActions(batch.map(item => decide(item, 'keep')))}>批量保留</button>
      <button className="quiet" disabled={busy || !batch.length} onClick={() => onActions(batch.map(item => decide(item, 'skip')))}>批量跳过</button>
    </div>}
    <ul className="commission-materials">{commission.materials.map(book => <li key={book.id}>
      <div className="commission-material-head">
        <FileText size={17} aria-hidden="true" />
        <div className="commission-material-name"><strong>{book.title || book.name}</strong>
          <p className="subtle">{[book.name !== book.title ? book.name : '', book.format.toUpperCase(),
            book.pages ? `${book.pages} 页` : '', `${book.characters.toLocaleString('zh-CN')} 字`, bookLabels[book.status]].filter(Boolean).join(' · ')}</p>
        </div>
        <div className="commission-actions">
          {(book.characters > 0 || Boolean(book.pages)) && <button className="quiet" onClick={() => setPreview({ book })}>查看原文</button>}
          {editable && <>
            {book.status !== 'inspecting' && <button className="quiet" disabled={busy} onClick={() => chooseFiles(book.id)} aria-label={`替换 ${book.name}`}>替换</button>}
            {(book.status === 'error' || book.status === 'skipped' || book.issues.some(issue => issue.kind === 'invalid')) &&
              <button className="quiet" disabled={busy} onClick={() => onActions([{ action: 'retryBook', bookId: book.id }])}
                aria-label={`重试 ${book.name}`}>{book.status === 'skipped' ? '重新体检' : '重试'}</button>}
            <button className="quiet" disabled={busy} onClick={() => onActions([{ action: 'remove', bookId: book.id }])} aria-label={`移除 ${book.name}`}>移除</button>
          </>}
        </div>
      </div>
      {book.recognized.length > 0 && <p className="subtle">已识别第 {book.recognized.join('、')} 页</p>}
      {book.issues.length > 0 && <ul className="commission-issues">{book.issues.map(issue => {
        const target = { book, issue }
        const handle = editable && book.status !== 'inspecting'
        const key = keyOf(target)
        return <li key={issue.id}>
          <div className="commission-issue-line">
            {handle && targets.length > 1 && <input type="checkbox" checked={selected.includes(key)} disabled={busy}
              aria-label={`选择 ${book.name}${issue.page ? `第 ${issue.page} 页` : ''} ${issue.message}`}
              onChange={event => setSelected(current => event.target.checked ? [...current, key] : current.filter(value => value !== key))} />}
            <span><strong>{issueLabels[issue.kind]}</strong> {issue.page ? `第 ${issue.page} 页 · ` : ''}{issue.message}</span>
            {issue.decision && <span className="commission-tag">{decisionLabels[issue.decision]}</span>}
          </div>
          <div className="commission-actions">
            {issue.page && <button className="quiet" onClick={() => setPreview({ book, page: issue.page })}>查看第 {issue.page} 页</button>}
            {handle && <>
              {ocr(target) && issue.decision !== 'ocr' && <button className="quiet" disabled={busy} onClick={() => onActions([decide(target, 'ocr')])}>选用 OCR</button>}
              {canKeep(book, issue) && issue.decision !== 'keep' && <button className="quiet" disabled={busy} onClick={() => onActions([decide(target, 'keep')])}>保留</button>}
              {issue.decision !== 'skip' && <button className="quiet" disabled={busy} onClick={() => onActions([decide(target, 'skip')])}>跳过</button>}
            </>}
          </div>
        </li>
      })}</ul>}
    </li>)}</ul>
    {editable && commission.materials.some(book => book.issues.some(issue => issue.kind === 'ocr' || issue.kind === 'quality')) &&
      <div className="commission-actions"><p className="subtle">拟定研究计划时会识别所选页。</p><button className="quiet" onClick={onOcr}>配置 OCR</button></div>}
    {preview && <Preview key={JSON.stringify([preview.book.id, preview.page])} id={commission.id} {...preview} onClose={() => setPreview(undefined)} />}
  </section>
}

function Preview({ id, book, page: initial, onClose }: { id: string; book: Material; page?: number; onClose: () => void }) {
  const [page, setPage] = useState(initial)
  const [starts, setStarts] = useState([0])
  const [data, setData] = useState<MaterialPreview>()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [image, setImage] = useState<number>()
  const start = starts.at(-1) ?? 0
  const pageAnchor = starts.length === 1 ? page : undefined
  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError('')
    api<MaterialPreview>(`${commissionApi(id)}/books/${encodeURIComponent(book.id)}/preview?start=${start}${pageAnchor ? `&page=${pageAnchor}` : ''}`,
      { signal: controller.signal }).then(result => { if (!controller.signal.aborted) setData(result) })
      .catch(failure => { if (!controller.signal.aborted) setError(messageOf(failure)) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [id, book.id, start, pageAnchor, attempt])
  const next = data ? data.start + data.blocks.length : 0
  const visible = data?.blocks.filter(block => !page || block.page === page) ?? []
  return <Dialog title="原著预览" className="commission-dialog" onClose={onClose}>
    <div className="commission-body">
      <h3>{book.title || book.name}</h3>
      {book.pages && book.format.toLowerCase() === 'pdf' && <div className="commission-actions">
        <label className="commission-page-picker">页码 <input type="number" min={1} max={book.pages} value={page ?? ''} placeholder="全文" onChange={event => {
          const value = event.currentTarget.valueAsNumber
          setPage(value >= 1 && value <= (book.pages ?? 0) ? value : undefined)
          setStarts([0])
        }} /></label>
        {page && <button className="outline" onClick={() => setImage(page)}>看第 {page} 页原图</button>}
      </div>}
      {loading ? <p className="subtle" role="status">正在读取原文…</p>
        : error ? <Trouble retry={() => setAttempt(value => value + 1)}>{error}</Trouble>
        : visible.length ? <div className="commission-preview-text">{visible.map((block, index) => <div className="source-block" key={index}>
          {(block.label || block.page || block.ocr) && <small>{[block.label, block.page && `第 ${block.page} 页`, block.ocr && 'OCR 识别'].filter(Boolean).join(' · ')}</small>}
          <p>{block.text}</p>
          {block.page && <button className="quiet" onClick={() => setImage(block.page)}>看原页</button>}
        </div>)}</div> : <p className="subtle">这里没有可显示的文本。</p>}
      <div className="commission-actions">
        {starts.length > 1 && <button className="outline" disabled={loading} onClick={() => setStarts(current => current.slice(0, -1))}>上一批原文</button>}
        {data && visible.length > 0 && visible.length === data.blocks.length && next < data.total &&
          <button className="outline" disabled={loading || Boolean(error)} onClick={() => setStarts(current => [...current, next])}>下一批原文</button>}
      </div>
    </div>
    {image !== undefined && <SourceImage id={id} bookId={book.id} page={image} onClose={() => setImage(undefined)} />}
  </Dialog>
}
