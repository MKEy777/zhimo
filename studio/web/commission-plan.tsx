import { useId, useState } from 'react'
import type { BookAssignment, Commission, CommissionAction, Outline } from '../shared/commission'
import type { ResearchMode } from '../shared/research'
import { thinkingLabels } from './model-profiles'
import { Trouble } from './ui'

export const researchModes = {
  light: { name: '轻量研究', format: '研究报告', description: '围绕你的问题查找并核对原著证据，交付 3–5 节带出处的研究报告。' },
  deep: { name: '深度精读', format: '综合读本', description: '通读你提供的全部正文，复读重点段落，沿问题串联各书的主要论述，交付带出处、词卡和关系图的系统读本。节选按所给范围研读。' },
} satisfies Record<ResearchMode, { name: string; format: string; description: string }>

export const scopeLabels = { full: '全本', excerpt: '节选', unknown: '范围待确认' }

export function ResearchModes({ value, onChange, disabled }: {
  value: ResearchMode; onChange: (value: ResearchMode) => void; disabled: boolean
}) {
  const descriptionId = useId()
  return <fieldset className="research-modes" disabled={disabled}>
    <legend>研究方式</legend>
    {(['light', 'deep'] as const).map(mode => {
      const option = researchModes[mode]
      const description = `${descriptionId}-${mode}`
      return <label key={mode} className={value === mode ? 'selected' : ''}>
        <input type="radio" name="research-mode" aria-label={option.name} aria-describedby={description}
          checked={value === mode} onChange={() => onChange(mode)} />
        <span><strong>{option.name}</strong><span id={description}>{option.description}</span></span>
      </label>
    })}
  </fieldset>
}

const mainSources = (book: BookAssignment) => book.sourceIds?.length ? book.sourceIds : [book.bookId]

function replaceBooks(outline: Outline, books: BookAssignment[], remap: Map<string, string>, split?: { from: string; to: string }): Outline {
  return { ...outline, books, sections: outline.sections.map(section => section.bookIds ? {
    ...section, bookIds: [...new Set(section.bookIds.flatMap(id => split?.from === id ? [id, split.to] : [remap.get(id) ?? id]))],
  } : section) }
}

export function reassignSource(outline: Outline, sourceId: string, destination: { bookId: string; kind: 'main' | 'auxiliary' } | undefined,
  metadata: { title: string; author?: string }): Outline {
  const owner = outline.books.find(book => mainSources(book).includes(sourceId) || book.auxiliaryIds?.includes(sourceId))
  if (!owner || destination?.bookId === owner.bookId) return outline
  const remaining = mainSources(owner).filter(id => id !== sourceId)
  if (!remaining.length && owner.auxiliaryIds?.length) return outline
  const remap = new Map<string, string>()
  if (owner.bookId === sourceId) remap.set(owner.bookId, remaining[0] ?? destination?.bookId ?? sourceId)
  const books = outline.books.flatMap(book => {
    if (book === owner) return remaining.length ? [{ ...book, bookId: remaining[0], sourceIds: remaining, auxiliaryIds: book.auxiliaryIds?.filter(id => id !== sourceId) }] : []
    if (book.bookId !== destination?.bookId) return [book]
    return [destination.kind === 'main'
      ? { ...book, sourceIds: [...mainSources(book), sourceId] }
      : { ...book, auxiliaryIds: [...(book.auxiliaryIds ?? []), sourceId] }]
  })
  if (!destination) books.push({ title: metadata.title, author: metadata.author, bookId: sourceId, sourceIds: [sourceId], auxiliaryIds: [], role: '主读', scope: 'unknown' })
  return replaceBooks(outline, books, remap, !destination && remaining.length ? { from: owner.bookId, to: sourceId } : undefined)
}

function SourceAssignments({ outline, book, label, change }: {
  outline: Outline; book: BookAssignment; label: (id: string) => { title: string; author?: string; name?: string }; change: (outline: Outline) => void
}) {
  const sources = mainSources(book)
  const auxiliary = book.auxiliaryIds ?? []
  function apply(next: BookAssignment, remap = new Map<string, string>()) {
    change(replaceBooks(outline, outline.books.map(item => item === book ? next : item), remap))
  }
  function reorder(index: number, step: number) {
    const ordered = sources.slice()
    const [moved] = ordered.splice(index, 1)
    ordered.splice(index + step, 0, moved)
    apply({ ...book, bookId: ordered[0], sourceIds: ordered }, new Map([[book.bookId, ordered[0]]]))
  }
  return <div className="research-files">
    {[...sources, ...auxiliary].map((id, index) => {
      const material = label(id)
      const title = material.name || material.title
      const main = index < sources.length
      const locked = main && sources.length === 1 && auxiliary.length > 0
      return <div className="research-file" key={id}>
        <span><strong>{title}</strong> · {main ? (index === 0 ? '首份主稿' : `主稿 ${index + 1}`) : '附属材料'}</span>
        {main && sources.length > 1 && <div className="commission-actions">
          <button type="button" className="quiet" disabled={!index} aria-label={`上移主稿 ${title}`} onClick={() => reorder(index, -1)}>上移</button>
          <button type="button" className="quiet" disabled={index === sources.length - 1} aria-label={`下移主稿 ${title}`} onClick={() => reorder(index, 1)}>下移</button>
        </div>}
        <select aria-label={`调整归属 ${title}`} value="" disabled={locked} onChange={event => {
          const target = event.target.value
          if (target === 'split') change(reassignSource(outline, id, undefined, material))
          else if (target === 'own-main') apply({ ...book, sourceIds: [...sources, id], auxiliaryIds: auxiliary.filter(item => item !== id) })
          else if (target === 'own-aux') {
            const remaining = sources.filter(item => item !== id)
            apply({ ...book, bookId: remaining[0], sourceIds: remaining, auxiliaryIds: [...auxiliary, id] }, new Map([[book.bookId, remaining[0]]]))
          } else if (target) {
            const [bookId, kind] = JSON.parse(target) as [string, 'main' | 'auxiliary']
            change(reassignSource(outline, id, { bookId, kind }, label(id)))
          }
        }}>
          <option value="">调整归属</option>
          {main && sources.length > 1 && <option value="own-aux">作为本书附属材料</option>}
          {!main && <option value="own-main">作为本书主稿</option>}
          {(!main || sources.length > 1) && <option value="split">单列为一部主著</option>}
          {outline.books.filter(item => item !== book).map(item => <optgroup key={item.bookId}
            label={[item.title || label(item.bookId).title, label(item.bookId).name].filter(Boolean).join(' · ')}>
            <option value={JSON.stringify([item.bookId, 'main'])}>归入主稿</option>
            <option value={JSON.stringify([item.bookId, 'auxiliary'])}>归入附属材料</option>
          </optgroup>)}
        </select>
        {locked && outline.books.length > 1 && <small className="subtle">移走首份主稿前，请先安置该书的附属材料或补入主稿。</small>}
      </div>
    })}
  </div>
}

type PlanAction = Extract<CommissionAction, { action: 'updatePlan' | 'revise' | 'confirm' }> | { action: 'edit' }

export function CommissionPlan({ commission, busy, failure, onAction, onCancel }: {
  commission: Commission & { outline: Outline }; busy: boolean; failure: string;
  onAction: (action: PlanAction) => Promise<boolean>; onCancel: () => void
}) {
  const { outline, outlineVersion, estimatedMinutes, planModel, ocrSummary } = commission
  const [draft, setDraft] = useState<{ outline: Outline; version?: string }>()
  const [feedback, setFeedback] = useState('')
  const [reviseVersion, setReviseVersion] = useState<string>()
  const shown = draft?.outline ?? outline
  const dirty = Boolean(draft && JSON.stringify(draft.outline) !== JSON.stringify(outline))
  const stale = Boolean((draft && draft.version !== outlineVersion) || (feedback.trim() && reviseVersion !== outlineVersion))
  const deep = commission.mode === 'deep'
  const canRevise = (commission.planRevisions ?? 0) < 2
  const recognized = commission.materials.filter(book => book.recognized.length > 0)
  const label = (id: string): { title: string; author?: string; name?: string } => commission.materials.find(material => material.id === id) ?? { title: '原著名称不可用' }
  const sourceName = (id: string) => {
    const material = label(id)
    return material.name || material.title
  }
  const format = researchModes[deep ? 'deep' : 'light']
  const uncovered = deep && shown.sections.every(section => section.bookIds?.length)
    ? shown.books.filter(book => !shown.sections.some(section => section.bookIds?.includes(book.bookId))) : []
  const invalid = uncovered.length > 0 || !shown.title.trim() || !shown.question.trim() || shown.sections.some(section => !section.title.trim() || !section.question.trim()) ||
    shown.books.some(book => !book.role.trim() || (book.title !== undefined && !book.title.trim()))
  const change = (outline: Outline) => setDraft(current => ({ outline, version: current ? current.version : outlineVersion }))
  async function submit(action: PlanAction) {
    if (await onAction(action)) { setDraft(undefined); setFeedback(''); setReviseVersion(undefined) }
  }
  return <section className="commission-outline commission-fields" aria-label="研究计划">
    <div className="commission-section-head"><h3>{shown.title}</h3>
      <span className="commission-tag">待确认</span></div>
    <p className="subtle">{format.name} · {format.format}</p>
    <dl className="commission-plan-facts">
      <div><dt>主模型</dt><dd>{commission.codex?.model ?? planModel?.name ?? '计划模型配置待核对'}</dd></div>
      <div><dt>主模型接口</dt><dd>{commission.codex ? '本机 Codex' : planModel?.origin ? <bdi>{planModel.origin}</bdi> : '暂无可显示的地址'}</dd></div>
      <div><dt>思考级别</dt><dd>{commission.codex ? commission.codex.effort ?? '默认' : planModel ? thinkingLabels[planModel.thinking] : '未能确认'}</dd></div>
      <div><dt>预计时间</dt><dd>{estimatedMinutes ? `${estimatedMinutes[0]}–${estimatedMinutes[1]} 分钟` : '暂未估计'}</dd></div>
      {commission.estimatedTokens && <div><dt>预计研究用量</dt><dd>{commission.estimatedTokens.map(n => n.toLocaleString()).join('–')} tokens</dd></div>}
      <div><dt>确认前已用</dt><dd>{commission.usage.toLocaleString()} tokens{commission.usageIncomplete && '（部分未回报）'}</dd></div>
      <div><dt>已处理 OCR 页</dt><dd>{ocrSummary ? `${ocrSummary.processed} 页` : recognized.length ?
        `${recognized.reduce((sum, book) => sum + book.recognized.length, 0)} 页` : '旧委托未记录'}</dd></div>
      <div><dt>OCR 缓存复用</dt><dd>{ocrSummary ? `${ocrSummary.reused} 页` : '旧委托未记录'}</dd></div>
    </dl>
    {commission.tokenEstimateBasis && <details className="commission-material-details">
      <summary>用量估算依据</summary>
      <p>预计取用 {commission.tokenEstimateBasis.sourceCharacters.toLocaleString()} 个原文字符，
        编排 {commission.tokenEstimateBasis.sections} 节，常规流程约 {commission.tokenEstimateBasis.calls} 次请求。
        工具补查、修订和重试会影响实际用量。</p>
    </details>}
    {recognized.length > 0 && <details className="commission-material-details">
      <summary>查看已处理的 OCR 页</summary>
      <ul>{recognized.map(book => <li key={book.id}>{book.title} · 第 {book.recognized.join('、')} 页</li>)}</ul>
    </details>}
    <label>研究主题<textarea rows={2} maxLength={3000} value={shown.question} disabled={busy}
      onChange={event => change({ ...shown, question: event.target.value })} /></label>
    <h4>章节与研究要点</h4>
    <ol>{shown.sections.map((section, index) => <li key={index}>
      <strong>{section.title}</strong><p className="subtle">{section.question}</p>
      {!!section.bookIds?.length && <small>{section.bookIds.map(id => shown.books.find(book => book.bookId === id)?.title || label(id).title).join('、')}</small>}
    </li>)}</ol>
    <h4>原著分工（{shown.books.length}）</h4>
    <ul>{shown.books.map(book => <li key={book.bookId}>
      <strong>{book.title || label(book.bookId).title}</strong> · {book.role}
      <span> · {scopeLabels[book.scope ?? 'unknown']}</span>
      {(book.author || label(book.bookId).author) && <span> · {book.author || label(book.bookId).author}</span>}
      {deep && <>
        <p className="subtle">主稿：{mainSources(book).map(sourceName).join('、')}</p>
        {!!book.auxiliaryIds?.length && <p className="subtle">附属材料：{book.auxiliaryIds.map(sourceName).join('、')}</p>}
      </>}
    </li>)}</ul>
    <details className="commission-material-details">
      <summary>直接编辑标题、要点与原著分工</summary>
      <fieldset className="research-edit" disabled={busy}>
        <label>计划标题<input value={shown.title} maxLength={200} onChange={event => change({ ...shown, title: event.target.value })} /></label>
        {shown.sections.map((section, index) => {
          const update = (next: typeof section) => change({ ...shown, sections: shown.sections.map((item, at) => at === index ? next : item) })
          return <fieldset key={index} className="research-edit-group"><legend>要点 {index + 1}</legend>
            <label>要点标题<input maxLength={200} value={section.title} onChange={event => update({ ...section, title: event.target.value })} /></label>
            <label>要点问题<textarea rows={2} maxLength={1200} value={section.question} onChange={event => update({ ...section, question: event.target.value })} /></label>
            <fieldset className="research-related-books"><legend>关联原著（未选时涵盖全部）</legend>{shown.books.map(book =>
              <label key={book.bookId}><input type="checkbox" checked={section.bookIds?.includes(book.bookId) ?? false} onChange={event => {
                const next = event.target.checked ? [...(section.bookIds ?? []), book.bookId] : section.bookIds?.filter(id => id !== book.bookId)
                update({ ...section, bookIds: next?.length ? next : undefined })
              }} />{book.title || label(book.bookId).title}</label>)}</fieldset>
            <div className="commission-actions">
              <button type="button" className="quiet" disabled={index === 0} onClick={() => {
                const sections = shown.sections.slice()
                sections.splice(index - 1, 2, section, sections[index - 1])
                change({ ...shown, sections })
              }}>上移要点</button>
              <button type="button" className="quiet" disabled={shown.sections.length <= (deep ? 1 : 3)} onClick={() =>
                change({ ...shown, sections: shown.sections.filter((_, at) => index !== at) })}>移除要点</button>
            </div>
          </fieldset>
        })}
        <button type="button" className="outline research-add-section" disabled={!deep && shown.sections.length >= 5} onClick={() =>
          change({ ...shown, sections: [...shown.sections, { title: '', question: '' }] })}>添加要点</button>
        {shown.books.map((book, index) => {
          const update = (next: BookAssignment) => change({ ...shown, books: shown.books.map((item, at) => at === index ? next : item) })
          return <fieldset key={book.bookId} className="research-edit-group"><legend>{book.title || label(book.bookId).title}</legend>
            <label>研读角色<input value={book.role} maxLength={1200} onChange={event => update({ ...book, role: event.target.value })} /></label>
            {deep && <>
              <label>书名<input value={book.title ?? label(book.bookId).title} maxLength={400} onChange={event => update({ ...book, title: event.target.value })} /></label>
              <label>作者<input value={book.author ?? label(book.bookId).author ?? ''} maxLength={400} onChange={event => update({ ...book, author: event.target.value })} /></label>
              <label>正文范围<select value={book.scope ?? 'unknown'} onChange={event => update({ ...book, scope: event.target.value as BookAssignment['scope'] })}>
                {Object.entries(scopeLabels).map(([value, text]) => <option key={value} value={value}>{text}</option>)}
              </select></label>
              <SourceAssignments outline={shown} book={book} label={label} change={change} />
            </>}
          </fieldset>
        })}
      </fieldset>
    </details>
    {canRevise ? <details className="commission-material-details">
      <summary>按意见重拟计划</summary>
      <label>调整研究要点（可选）<textarea rows={2} maxLength={3000} value={feedback} disabled={busy}
        placeholder="例如，补充两位作者观点不同的地方" onChange={event => {
          if (!feedback.trim()) setReviseVersion(outlineVersion)
          setFeedback(event.target.value)
        }} /></label>
    </details> : <p className="subtle">已按意见重拟两次。仍可直接编辑计划。</p>}
    {dirty && !stale && <p className="subtle" role="status">直接修改尚未保存。按意见重拟会采用当前主题并重新安排要点与分工。</p>}
    {dirty && uncovered.length > 0 && <p className="subtle" role="status">请为{uncovered.map(book => book.title || label(book.bookId).title).join('、')}安排研究要点。</p>}
    {stale && <Trouble>另一处已更新计划。载入最新版本后，可以重新调整并确认。
      <button className="quiet" disabled={busy} onClick={() => { setDraft(undefined); setFeedback(''); setReviseVersion(undefined) }}>载入最新计划</button>
    </Trouble>}
    {failure && <Trouble>{failure}</Trouble>}
    <div className="commission-disclosure">
      <h4>开始研究后发送的材料</h4>
      <p>{deep
        ? '深度精读会发送研究问题、计划、纳入正文范围的原著全文及相关附属材料。原著会分段发送，用于通读、复读和核验。'
        : '轻量研究会发送研究问题、计划、检索得到的原著片段及写作和核验所需的上下文。'}</p>
      <p>模型服务商可能对请求收费。确认一次即可在后台继续。</p>
    </div>
    <div className="commission-actions commission-footer plan-actions">
      <button className="quiet" disabled={busy} onClick={onCancel}>取消委托</button>
      <button className="quiet" disabled={busy} onClick={() => void submit({ action: 'edit' })}>返回编辑材料</button>
      {dirty && !feedback.trim() && <button className="outline" disabled={busy || stale || invalid || !outlineVersion}
        onClick={() => outlineVersion && void submit({ action: 'updatePlan', outlineVersion, outline: shown })}>保存计划修改</button>}
      {canRevise && feedback.trim() ? <button className="solid" disabled={busy || stale || !shown.question.trim()}
        onClick={() => void submit({ action: 'revise', question: shown.question.trim(), feedback: feedback.trim() })}>按意见重拟</button>
      : <button className="solid" disabled={busy || stale || dirty || !outlineVersion} onClick={() => {
        if (outlineVersion) void submit({ action: 'confirm', outlineVersion })
      }}>开始研究</button>}
    </div>
  </section>
}
