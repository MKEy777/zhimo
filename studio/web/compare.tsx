import { useState } from 'react'
import { Check, PenLine } from 'lucide-react'
import { diffChars } from 'diff'
import type { Passage, ReaderGroup } from '../shared/types'
import type { EditAction } from './agent'
import { messageOf } from './api'
import { Trouble } from './ui'

export default function Compare({ group, passage, replacement, onReplace }: { group: ReaderGroup; passage: Passage; replacement: string; onReplace: EditAction }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [applied, setApplied] = useState(false)
  const block = group.chapters.find(chapter => chapter.id === passage.chapterId)?.blocks.find(item => item.id === passage.blockId)
  const unchanged = block?.text.slice(passage.from, passage.to) === passage.text
  const supported = block?.kind === 'p' && !block.annotated && !block.citations.length && (!block.markdown || block.markdown === block.text)
  const valid = replacement.trim() && !/[\r\n]/.test(replacement) && replacement !== passage.text
  const reason = !supported ? '此处可预览改写。普通无引文段落可直接采纳。'
    : block.edited ? '这段已有改写，可在读本中撤销。'
    : !unchanged ? '读本内容已变化。请重新划选并生成预览。'
    : !valid ? '替换文字须为有改动的单段内容。' : ''
  const diff = diffChars(passage.text, replacement, { maxEditLength: 3000 }) || [{ value: passage.text, removed: true }, { value: replacement, added: true }]
  async function accept() {
    setBusy(true)
    setError('')
    try { await onReplace(passage, replacement); setApplied(true) }
    catch (failure) { setError(messageOf(failure)) }
    finally { setBusy(false) }
  }
  return <section className="compare" aria-label="改写对比">
    <h4><PenLine size={15} />改写对比</h4>
    <div className="compare-grid">
      <section><h5>原选段</h5><p>{diff.map((part, index) => part.added ? null : part.removed ? <del key={index}>{part.value}</del> : <span key={index}>{part.value}</span>)}</p></section>
      <section><h5>改写稿</h5><p>{diff.map((part, index) => part.removed ? null : part.added ? <ins key={index}>{part.value}</ins> : <span key={index}>{part.value}</span>)}</p></section>
    </div>
    {reason && <p className="subtle">{reason}</p>}
    {error && <Trouble>{error}</Trouble>}
    {applied && block?.edited ? <p className="success" role="status"><Check size={15} />已采纳</p> :
      <button className="solid" onClick={() => void accept()} disabled={busy || Boolean(reason)}>{busy ? '正在保存…' : '采纳替换'}</button>}
  </section>
}
