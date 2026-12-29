import { useMemo, useState } from 'react'
import { ArrowUpRight, BookOpen, Check, PenLine } from 'lucide-react'
import { diffChars } from 'diff'
import { safeSliceText } from '../shared/annotations'
import { validRange, type ReadingTarget } from '../shared/location'
import type { Passage, ReaderGroup } from '../shared/types'
import type { RewritePreview } from '../shared/workbench'
import type { EditAction } from './agent'
import { messageOf } from './api'
import { CitationLinks, type OpenCitation } from './concepts'
import { Trouble } from './ui'

type LegacyCompareProps = {
  group: ReaderGroup
  passage: Passage
  replacement: string
  onReplace: EditAction
  preview?: undefined
}

type PreviewCompareProps = {
  group: ReaderGroup
  preview: RewritePreview
  onApply?: (preview: RewritePreview) => Promise<void>
  onSource?: OpenCitation
  onVisit?: (target: ReadingTarget) => void
  onChanged?: () => void
  passage?: undefined
  replacement?: undefined
  onReplace?: undefined
}

export type CompareProps = LegacyCompareProps | PreviewCompareProps

function LegacyCompare({ group, passage, replacement, onReplace }: LegacyCompareProps) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [applied, setApplied] = useState(false)
  const block = group.chapters
    .find(chapter => chapter.id === passage.chapterId)
    ?.blocks.find(item => item.id === passage.blockId)
  const unchanged = block?.text.slice(passage.from, passage.to) === passage.text
  const supported =
    block?.kind === 'p' &&
    !block.annotated &&
    !block.citations.length &&
    (!block.markdown || block.markdown === block.text)
  const valid = replacement.trim() && !/[\r\n]/.test(replacement) && replacement !== passage.text
  const reason = !supported
    ? '此处可预览改写。普通无引文段落可直接采纳。'
    : block.edited
      ? '这段已有改写，可在读本中撤销。'
      : !unchanged
        ? '读本内容已变化。请重新划选并生成预览。'
        : !valid
          ? '替换文字须为有改动的单段内容。'
          : ''
  const diff = diffChars(passage.text, replacement, { maxEditLength: 3000 }) || [
    { value: passage.text, removed: true },
    { value: replacement, added: true },
  ]

  async function accept() {
    setBusy(true)
    setError('')
    try {
      await onReplace(passage, replacement)
      setApplied(true)
    } catch (failure) {
      setError(messageOf(failure))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="compare" aria-label="改写对比">
      <h4>
        <PenLine size={15} />
        改写对比
      </h4>
      <div className="compare-grid">
        <section>
          <h5>原选段</h5>
          <p>
            {diff.map((part, index) =>
              part.added ? null : part.removed ? (
                <del key={index}>{part.value}</del>
              ) : (
                <span key={index}>{part.value}</span>
              ),
            )}
          </p>
        </section>
        <section>
          <h5>改写稿</h5>
          <p>
            {diff.map((part, index) =>
              part.removed ? null : part.added ? (
                <ins key={index}>{part.value}</ins>
              ) : (
                <span key={index}>{part.value}</span>
              ),
            )}
          </p>
        </section>
      </div>
      {reason && <p className="subtle">{reason}</p>}
      {error && <Trouble>{error}</Trouble>}
      {applied && block?.edited ? (
        <p className="success" role="status">
          <Check size={15} />
          已采纳
        </p>
      ) : (
        <button className="solid" onClick={() => void accept()} disabled={busy || Boolean(reason)}>
          {busy ? '正在保存…' : '采纳替换'}
        </button>
      )}
    </section>
  )
}

function PreviewCompare({ group, preview, onApply, onSource, onVisit, onChanged }: PreviewCompareProps) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [applied, setApplied] = useState(false)

  const parts = preview.range.parts
  const firstPart = parts[0]
  const lastPart = parts.at(-1)
  const stale = !parts.length || parts.some(part => {
    const block = group.chapters.find(chapter => chapter.id === part.chapterId)?.blocks.find(row => row.id === part.blockId)
    return !block || !validRange(block.text, part.from, part.to, part.text)
  })
  const blocked = preview.blocked || (stale ? '原选区已变化，请重新划选并生成改写预览。' : undefined)

  const originalText = useMemo(() => parts.map(part => part.text).join('\n\n'), [parts])
  const proposedText = useMemo(
    () => preview.paragraphs.map(paragraph => paragraph.text).join('\n\n'),
    [preview.paragraphs],
  )

  const diff = useMemo(
    () =>
      diffChars(originalText, proposedText, { maxEditLength: 6000 }) || [
        { value: originalText, removed: true },
        { value: proposedText, added: true },
      ],
    [originalText, proposedText],
  )

  const citationStats = useMemo(() => {
    const beforeSet = new Set<string>()
    for (const part of parts) {
      const block = group.chapters
        .find(chapter => chapter.id === part.chapterId)
        ?.blocks.find(item => item.id === part.blockId)
      for (const cid of block?.citations ?? []) beforeSet.add(cid)
    }
    const afterSet = new Set<string>()
    for (const paragraph of preview.paragraphs) {
      for (const cid of paragraph.citations) afterSet.add(cid)
    }
    const added = [...afterSet].filter(id => !beforeSet.has(id))
    const removed = [...beforeSet].filter(id => !afterSet.has(id))
    return {
      before: beforeSet.size,
      after: afterSet.size,
      added,
      removed,
      allAfter: [...afterSet],
    }
  }, [group.chapters, parts, preview.paragraphs])

  const firstChapter = group.chapters.find(ch => ch.id === firstPart?.chapterId)?.title
  const lastChapter = group.chapters.find(ch => ch.id === lastPart?.chapterId)?.title

  async function accept() {
    if (!onApply || blocked) return
    setBusy(true)
    setError('')
    try {
      await onApply(preview)
      setApplied(true)
      onChanged?.()
    } catch (failure) {
      setError(messageOf(failure))
    } finally {
      setBusy(false)
    }
  }

  const newEvidence = (preview.evidence ?? []).filter(item => citationStats.added.includes(item.id))
  const knownAfterCitations = citationStats.allAfter.filter(id => Boolean(group.citations[id]) && !newEvidence.some(item => item.id === id))

  return (
    <section className="compare" aria-label="改写对比">
      <h4>
        <PenLine size={15} />
        改写对比
      </h4>

      {firstPart && (
        <p className="compare-range-note">
          {parts.length > 1 && lastPart
            ? `跨 ${parts.length} 段选区 · 首段（${firstChapter || firstPart.chapterId}：「${safeSliceText(firstPart.text, 18)}」）至末段（${lastChapter || lastPart.chapterId}：「${safeSliceText(lastPart.text, 18)}」）`
            : `选段位置：${firstChapter || firstPart.chapterId} · 字符 ${firstPart.from}–${firstPart.to}`}
        </p>
      )}

      <div className="compare-impact" aria-label="影响范围">
        <span className="compare-impact-chip">
          引用 {citationStats.before} → {citationStats.after}
          {citationStats.added.length > 0 ? ` (+${citationStats.added.length})` : ''}
          {citationStats.removed.length > 0 ? ` (-${citationStats.removed.length})` : ''}
        </span>
        <span className="compare-impact-chip">命中词 {preview.terms} 处</span>
        <span className={`compare-impact-chip${preview.notes > 0 ? ' has-warning' : ''}`}>
          笔记 {preview.notes} 条
        </span>
        <span className={`compare-impact-chip${preview.highlights > 0 ? ' has-warning' : ''}`}>
          划线 {preview.highlights} 处
        </span>
      </div>
      {!applied && !blocked && (preview.notes > 0 || preview.highlights > 0) && (
        <p className="subtle">采纳后，受影响的笔记和划线会移到改写稿最后一段的末尾。原摘录会保留，撤销可恢复原位置。</p>
      )}

      <div className="compare-grid">
        <section>
          <h5>原选段</h5>
          <p>
            {diff.map((part, index) =>
              part.added ? null : part.removed ? (
                <del key={index}>{part.value}</del>
              ) : (
                <span key={index}>{part.value}</span>
              ),
            )}
          </p>
        </section>
        <section>
          <h5>改写稿（{preview.paragraphs.length} 段）</h5>
          <p>
            {diff.map((part, index) =>
              part.removed ? null : part.added ? (
                <ins key={index}>{part.value}</ins>
              ) : (
                <span key={index}>{part.value}</span>
              ),
            )}
          </p>
        </section>
      </div>

      {knownAfterCitations.length > 0 && onSource && (
        <div className="compare-evidence-refs">
          <CitationLinks ids={knownAfterCitations} group={group} onSource={onSource} />
        </div>
      )}

      {newEvidence.length > 0 && (onVisit || onSource) && (
        <div className="compare-evidence-refs" aria-label="新增原著依据">
          {newEvidence.map(item => (
            <button
              type="button"
              key={item.id}
              className="reference-link"
              title={item.quote}
              onClick={() => {
                if (onVisit) {
                  onVisit({
                    kind: 'source',
                    sourceId: item.sourceId,
                    block: item.block,
                    from: item.offset,
                    to: item.offset + item.quote.length,
                    text: item.quote,
                  })
                } else if (onSource) {
                  onSource(item.id)
                }
              }}
            >
              <BookOpen size={14} />
              <span>新增依据 · {item.label}</span>
              <ArrowUpRight size={13} />
            </button>
          ))}
        </div>
      )}

      {!applied && blocked && (
        <p className="subtle compare-blocked" role="note">
          {blocked}
        </p>
      )}

      {error && <Trouble>{error}</Trouble>}

      {applied ? (
        <p className="success" role="status">
          <Check size={15} />
          已采纳
        </p>
      ) : (
        <button
          type="button"
          className="solid"
          onClick={() => void accept()}
          disabled={busy || Boolean(blocked) || !onApply}
        >
          {busy ? '正在保存…' : '采纳替换'}
        </button>
      )}
    </section>
  )
}

export default function Compare(props: CompareProps) {
  if (props.preview) return <PreviewCompare {...props} />
  return <LegacyCompare {...props} />
}
