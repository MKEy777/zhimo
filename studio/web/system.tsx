import { useEffect, useRef, useState } from 'react'
import { Download } from 'lucide-react'
import { api, messageOf, request } from './api'
import { Dialog, Trouble } from './ui'
import { SampleSources } from './sample-sources'

type Retrieval = { mode: 'basic' | 'qmd'; status: 'missing' | 'ready' | 'invalid' | 'disabled'; version?: string }
type SystemInfo = { appVersion: string; portable: boolean; dataLocation: string; retrieval: Retrieval }
type Diagnostics = Pick<SystemInfo, 'appVersion' | 'portable' | 'retrieval'> & {
  platform: string; arch: string; node: string; uptimeSeconds: number; events: { time: string; code: string }[]
}

const retrievalStatus: Record<Retrieval['status'], string> = {
  ready: '检索扩展已就绪',
  missing: '未安装检索扩展',
  invalid: '检索扩展无法使用，已回退至本机基础检索',
  disabled: '检索扩展已停用',
}

function useSystemData<T>(path: string) {
  const [value, setValue] = useState<T>()
  const [failure, setFailure] = useState('')
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    setFailure('')
    void api<T>(path, { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) setValue(result)
    }).catch(error => {
      if (!controller.signal.aborted) setFailure(messageOf(error))
    })
    return () => controller.abort()
  }, [path, attempt])
  return { value, failure, retry: () => setAttempt(attempt + 1) }
}

export function AboutDialog({ onClose, onDiagnostics }: { onClose: () => void; onDiagnostics: () => void }) {
  const { value, failure, retry } = useSystemData<SystemInfo>('/api/system/info')
  return <Dialog title="关于知墨" className="system-dialog" onClose={onClose}>
    <div className="system-body">
      {failure ? <Trouble retry={retry}>{failure}</Trouble> : !value ? <p className="subtle" role="status">正在读取本机信息…</p> : <dl className="system-facts">
        <dt>版本</dt><dd>{value.appVersion}{value.portable && ' · 便携版'}</dd>
        <dt>资料目录</dt><dd>{value.dataLocation}</dd>
        <dt>检索方式</dt><dd>{value.retrieval.mode === 'qmd' ? 'QMD 检索' : '本机基础检索'}<br />
          <small>{retrievalStatus[value.retrieval.status]}{value.retrieval.version && ` · ${value.retrieval.version}`}</small></dd>
      </dl>}
      <section aria-labelledby="sample-sources-title"><h3 id="sample-sources-title">试读卷来源</h3><SampleSources /></section>
      <div className="system-links">
        <a className="outline" href="/help/guide.html" target="_blank" rel="noreferrer">使用说明</a>
        <a className="outline" href="/help/privacy.html" target="_blank" rel="noreferrer">隐私说明</a>
        <a className="outline" href="/help/licenses.txt" target="_blank" rel="noreferrer">第三方许可</a>
        <button type="button" className="outline" onClick={onDiagnostics}>诊断与导出</button>
      </div>
    </div>
  </Dialog>
}

export function DiagnosticsDialog({ onClose }: { onClose: () => void }) {
  const { value, failure, retry } = useSystemData<Diagnostics>('/api/system/diagnostics')
  const [exportFailure, setExportFailure] = useState('')
  const [busy, setBusy] = useState(false)
  const controller = useRef<AbortController | null>(null)
  useEffect(() => () => controller.current?.abort(), [])
  async function download() {
    if (controller.current) return
    const pending = new AbortController()
    controller.current = pending
    setBusy(true)
    setExportFailure('')
    try {
      const response = await request('/api/system/diagnostics/export', { method: 'POST', signal: pending.signal })
      const blob = await response.blob()
      if (pending.signal.aborted) return
      const url = URL.createObjectURL(blob)
      try {
        const anchor = document.createElement('a')
        anchor.href = url
        anchor.download = '知墨诊断.json'
        anchor.click()
      } finally { window.setTimeout(() => URL.revokeObjectURL(url), 1000) }
    } catch (error) {
      if (!pending.signal.aborted) setExportFailure(messageOf(error))
    } finally {
      controller.current = null
      if (!pending.signal.aborted) setBusy(false)
    }
  }
  return <Dialog title="诊断与导出" className="system-dialog" onClose={onClose}>
    <div className="system-body">
      <p className="subtle">诊断包含应用版本、运行环境、检索状态和事件代码。导出会生成本地文件，你可以先查看内容，再决定是否分享。</p>
      {failure ? <Trouble retry={retry}>{failure}</Trouble> : !value ? <p className="subtle" role="status">正在读取诊断信息…</p>
        : <pre className="diagnostics-preview" tabIndex={0} aria-label="诊断预览">{JSON.stringify(value, null, 2)}</pre>}
      {exportFailure && <Trouble>{exportFailure}</Trouble>}
      <div className="system-links"><button className="solid" type="button" disabled={!value || busy}
        onClick={() => void download()}><Download size={16} />{busy ? '正在导出…' : '导出诊断'}</button></div>
    </div>
  </Dialog>
}
