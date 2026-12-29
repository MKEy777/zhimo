import { useEffect, useRef, useState } from 'react'
import { Check, Copy, Minus, Plus, RotateCcw } from 'lucide-react'
import { copyText, renderSafeMermaid } from './sanitize'

export interface MermaidViewProps {
  code: string
  isIncomplete?: boolean
  title?: string
}

export default function MermaidView({ code, isIncomplete = false, title }: MermaidViewProps) {
  const [svg, setSvg] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [zoom, setZoom] = useState(1)
  const [copied, setCopied] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const copiedTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const mounted = useRef(false)

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false; clearTimeout(copiedTimer.current) }
  }, [])

  useEffect(() => {
    if (isIncomplete) return
    let cancelled = false
    setLoading(true)
    setError('')
    void renderSafeMermaid(code)
      .then(rendered => {
        if (!cancelled) {
          setSvg(rendered)
          setError('')
        }
      })
      .catch(failure => {
        if (!cancelled) {
          setSvg('')
          setError(failure instanceof Error ? failure.message : '流程图渲染失败。')
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => { cancelled = true }
  }, [code, isIncomplete, attempt])

  async function handleCopy() {
    const ok = await copyText(code)
    if (ok && mounted.current) {
      setCopied(true)
      clearTimeout(copiedTimer.current)
      copiedTimer.current = setTimeout(() => setCopied(false), 1800)
    }
  }

  return (
    <div className="wb-mermaid" role="region" aria-label={title || '流程图'}>
      <div className="wb-mermaid-bar">
        <span className="wb-mermaid-tag">Mermaid 图示</span>
        <div className="wb-mermaid-tools">
          <button
            type="button"
            className="icon-btn small"
            aria-label="放大图示"
            onClick={() => setZoom(z => Math.min(2.2, Number((z + 0.2).toFixed(2))))}
            disabled={!svg}
          >
            <Plus size={14} />
          </button>
          <button
            type="button"
            className="icon-btn small"
            aria-label="缩小图示"
            onClick={() => setZoom(z => Math.max(0.5, Number((z - 0.2).toFixed(2))))}
            disabled={!svg}
          >
            <Minus size={14} />
          </button>
          <button
            type="button"
            className="icon-btn small"
            aria-label="重置图示比例"
            onClick={() => setZoom(1)}
            disabled={!svg || zoom === 1}
          >
            <RotateCcw size={14} />
          </button>
          <button
            type="button"
            className="quiet wb-mini-btn"
            onClick={() => void handleCopy()}
          >
            {copied ? <Check size={13} /> : <Copy size={13} />}
            <span>{copied ? '已复制源码' : '复制源码'}</span>
          </button>
        </div>
      </div>

      {isIncomplete ? (
        <p className="subtle wb-mermaid-status" role="status">正在接收图示内容…</p>
      ) : loading && !svg ? (
        <p className="subtle wb-mermaid-status" role="status">正在本地绘制图示…</p>
      ) : error ? (
        <div className="wb-mermaid-fallback">
          <p className="trouble" role="alert">图示未能渲染：{error}</p>
          <button type="button" className="quiet wb-mini-btn" onClick={() => setAttempt(value => value + 1)}>重试绘制</button>
          <pre className="wb-code-pre">{code}</pre>
        </div>
      ) : (
        <div className="wb-mermaid-viewport">
          <div
            className="wb-mermaid-canvas"
            style={{ transform: `scale(${zoom})`, transformOrigin: 'top center' }}
            dangerouslySetInnerHTML={{ __html: svg }}
          />
        </div>
      )}

      {!error && (
        <details className="wb-source-details">
          <summary>查看图示源码</summary>
          <pre className="wb-code-pre">{code}</pre>
        </details>
      )}
    </div>
  )
}
