import { lazy, Suspense, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Check, Copy, Download, FileSpreadsheet } from 'lucide-react'
import { createMathPlugin } from '@streamdown/math'
import {
  extractTableDataFromElement,
  Streamdown,
  tableDataToCSV,
  tableDataToMarkdown,
  type Components,
  type CustomRendererProps,
  type PluginConfig,
} from 'streamdown/core'
import 'katex/dist/katex.min.css'
import { copyText, downloadCsv } from './workbench/sanitize'

const MermaidView = lazy(() => import('./workbench/mermaid-view'))

const mathPlugin = createMathPlugin({
  singleDollarTextMath: true,
  errorColor: 'var(--seal, #943d30)',
})

function MermaidFenceRenderer({ code, isIncomplete }: CustomRendererProps) {
  return (
    <Suspense fallback={<p className="subtle" role="status">正在加载流程图组件…</p>}>
      <MermaidView code={code} isIncomplete={isIncomplete} />
    </Suspense>
  )
}

const richPlugins: PluginConfig = {
  math: mathPlugin,
  renderers: [{ language: 'mermaid', component: MermaidFenceRenderer }],
}

function RichMarkdownTable({ children }: { children?: ReactNode }) {
  const tableRef = useRef<HTMLTableElement>(null)
  const [status, setStatus] = useState('')

  function readData() {
    if (!tableRef.current) return undefined
    return extractTableDataFromElement(tableRef.current)
  }

  async function handleCopy(kind: 'md' | 'csv') {
    const data = readData()
    if (!data) return
    const text = kind === 'csv' ? tableDataToCSV(data) : tableDataToMarkdown(data)
    if (await copyText(text)) {
      setStatus(kind === 'csv' ? '已复制 CSV' : '已复制表格')
      setTimeout(() => setStatus(''), 1800)
    }
  }

  function handleDownloadCsv() {
    const data = readData()
    if (!data) return
    downloadCsv(tableDataToCSV(data), 'table.csv')
  }

  return (
    <div className="md-table-wrap">
      <div className="md-table-tools">
        <div className="wb-action-btns">
          <button type="button" className="quiet wb-mini-btn" onClick={() => void handleCopy('md')}>
            <Copy size={13} />
            <span>复制表格</span>
          </button>
          <button type="button" className="quiet wb-mini-btn" onClick={() => void handleCopy('csv')}>
            <FileSpreadsheet size={13} />
            <span>复制 CSV</span>
          </button>
          <button type="button" className="quiet wb-mini-btn" onClick={handleDownloadCsv}>
            <Download size={13} />
            <span>导出 CSV</span>
          </button>
        </div>
        {status && (
          <span className="wb-inline-status" role="status">
            <Check size={12} />
            {status}
          </span>
        )}
      </div>
      <div className="table-scroll" tabIndex={0} role="region" aria-label="表格">
        <table ref={tableRef}>{children}</table>
      </div>
    </div>
  )
}

const baseComponents: Components = {
  a: ({ children }) => <span>{children}</span>,
  img: ({ alt }) => (alt ? <span>{alt}</span> : null),
  table: ({ children }) => (
    <div className="table-scroll" tabIndex={0} role="region" aria-label="表格">
      <table>{children}</table>
    </div>
  ),
}

const richComponents: Components = {
  a: ({ children }) => <span>{children}</span>,
  img: ({ alt }) => (alt ? <span>{alt}</span> : null),
  table: ({ children }) => <RichMarkdownTable>{children}</RichMarkdownTable>,
}

export function Markdown({
  content,
  streaming = false,
  rich = false,
}: {
  content: string
  streaming?: boolean
  rich?: boolean
}) {
  return (
    <div className="markdown">
      <Streamdown
        mode={streaming ? 'streaming' : 'static'}
        isAnimating={streaming}
        components={rich ? richComponents : baseComponents}
        plugins={rich ? richPlugins : undefined}
        controls={false}
        skipHtml
        urlTransform={() => ''}
      >
        {content}
      </Streamdown>
    </div>
  )
}
