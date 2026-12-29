import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { DragEvent } from 'react'
import {
  AlertTriangle,
  Archive,
  Check,
  Download,
  FolderCheck,
  HardDrive,
  Info,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Upload,
} from 'lucide-react'
import type {
  BackupJobStatus,
  BackupOverview,
  BrowserSettingsSnapshot,
  RestoreCommitResult,
  RestorePreflightResult,
} from '../../shared/backup'
import { messageOf } from '../api'
import { Dialog, Trouble } from '../ui'
import {
  acknowledgeBrowserSettings,
  applyBrowserSettings,
  cancelBackupJob,
  cancelPreflight,
  commitRestore,
  deleteBackupJob,
  downloadBackupArchive,
  fetchBackupOverview,
  formatBytes,
  formatTime,
  pollBackupJob,
  preflightBackupFile,
  readBrowserSettings,
  rollbackLibrary,
  startBackupJob,
  switchLibrary,
  themeLabel,
  waitForServerHealth,
} from './api'
import './backup.css'

type BackupTab = 'create' | 'restore' | 'library'

function describeBrowserSettings(settings?: BrowserSettingsSnapshot | null): string {
  if (!settings) return '无'
  const parts: string[] = []
  if (settings.readingPreferences) {
    parts.push(`字号 ${settings.readingPreferences.size}`, `主题 ${themeLabel(settings.readingPreferences.theme)}`)
  }
  if (settings.recentGroup) {
    parts.push(`最近书组 ${settings.recentGroup}`)
  }
  return parts.length ? parts.join(' · ') : '无'
}

export function BackupDialog({ onClose }: { onClose: () => void }) {
  const [tab, setTab] = useState<BackupTab>('create')
  const [overview, setOverview] = useState<BackupOverview>()
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')

  // Create backup state
  const [includeBrowserSettings, setIncludeBrowserSettings] = useState(true)
  const [backupJob, setBackupJob] = useState<BackupJobStatus>()
  const [backupError, setBackupError] = useState('')
  const [downloading, setDownloading] = useState(false)
  const [downloadNotice, setDownloadNotice] = useState('')

  // Preflight & restore state
  const [dragging, setDragging] = useState(false)
  const [checking, setChecking] = useState(false)
  const [restoreError, setRestoreError] = useState('')
  const [preflight, setPreflight] = useState<RestorePreflightResult>()
  const [restoreConfirmed, setRestoreConfirmed] = useState(false)
  const [committing, setCommitting] = useState(false)
  const [restored, setRestored] = useState<RestoreCommitResult>()
  const [applyRestoredPrefs, setApplyRestoredPrefs] = useState(true)

  // Switch & rollback state
  const [switchingMessage, setSwitchingMessage] = useState('')
  const [switchError, setSwitchError] = useState('')
  const [switchSuccess, setSwitchSuccess] = useState('')
  const [rollbackConfirmed, setRollbackConfirmed] = useState(false)
  const [restorePreviousPrefs, setRestorePreviousPrefs] = useState(false)

  const fileInputId = useId()
  const fileInputRef = useRef<HTMLInputElement>(null)
  const preflightAbort = useRef<AbortController | null>(null)
  const switchAbort = useRef<AbortController | null>(null)

  const refreshOverview = useCallback(async (signal?: AbortSignal) => {
    setLoadError('')
    try {
      const next = await fetchBackupOverview(signal)
      setOverview(next)
      if (next.lastFailure) {
        setSwitchError(`上次切换失败，已自动回退到原资料库：${next.lastFailure.reason}`)
      }
      return next
    } catch (error) {
      if (!signal?.aborted) setLoadError(messageOf(error))
      return undefined
    } finally {
      if (!signal?.aborted) setLoading(false)
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    void refreshOverview(controller.signal)
    return () => {
      controller.abort()
      preflightAbort.current?.abort()
      switchAbort.current?.abort()
    }
  }, [refreshOverview])

  // Poll active backup creation job
  useEffect(() => {
    if (!backupJob || backupJob.state !== 'running') return
    const controller = new AbortController()
    const timer = setInterval(() => {
      pollBackupJob(backupJob.id, controller.signal).then(status => {
        setBackupJob(status)
        if (status.state !== 'running') {
          void refreshOverview()
        }
      }).catch(error => {
        if (!controller.signal.aborted) setBackupError(messageOf(error))
      })
    }, 350)
    return () => {
      clearInterval(timer)
      controller.abort()
    }
  }, [backupJob?.id, backupJob?.state, refreshOverview])

  const locked = Boolean(switchingMessage)

  async function handleStartBackup() {
    setBackupError('')
    setDownloadNotice('')
    try {
      const browserSettings = includeBrowserSettings ? readBrowserSettings() : undefined
      const job = await startBackupJob(browserSettings)
      setBackupJob(job)
    } catch (error) {
      setBackupError(messageOf(error))
      void refreshOverview()
    }
  }

  async function handleCancelBackup() {
    if (!backupJob) return
    setBackupError('')
    try {
      const status = await cancelBackupJob(backupJob.id)
      setBackupJob(status)
      void refreshOverview()
    } catch (error) {
      setBackupError(messageOf(error))
    }
  }

  async function handleDownloadBackup() {
    if (!backupJob || backupJob.state !== 'ready' || !backupJob.fileName || downloading) return
    setDownloading(true)
    setBackupError('')
    setDownloadNotice('')
    try {
      const outcome = await downloadBackupArchive(backupJob.id, backupJob.fileName)
      if (outcome === 'saved') {
        setDownloadNotice('备份文件已开始保存，请妥善存放到安全位置。')
      }
    } catch (error) {
      setBackupError(messageOf(error))
    } finally {
      setDownloading(false)
    }
  }

  async function handleDiscardBackup() {
    if (!backupJob) return
    try {
      await deleteBackupJob(backupJob.id)
    } catch { /* ignore */ }
    setBackupJob(undefined)
    setDownloadNotice('')
    setBackupError('')
  }

  async function handlePreflightFile(file: File) {
    preflightAbort.current?.abort()
    if (preflight) {
      void cancelPreflight(preflight.preflightId).catch(() => undefined)
    }
    const controller = new AbortController()
    preflightAbort.current = controller
    setChecking(true)
    setRestoreError('')
    setPreflight(undefined)
    setRestored(undefined)
    setRestoreConfirmed(false)
    try {
      const result = await preflightBackupFile(file, controller.signal)
      setPreflight(result)
      setApplyRestoredPrefs(Boolean(result.browserSettings))
    } catch (error) {
      if (!controller.signal.aborted) {
        setRestoreError(messageOf(error))
      }
    } finally {
      if (preflightAbort.current === controller) preflightAbort.current = null
      setChecking(false)
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  function handleDrop(event: DragEvent) {
    event.preventDefault()
    setDragging(false)
    const file = event.dataTransfer.files[0]
    if (file && !checking && !committing) void handlePreflightFile(file)
  }

  async function handleCancelPreflight() {
    preflightAbort.current?.abort()
    if (preflight) {
      await cancelPreflight(preflight.preflightId).catch(() => undefined)
    }
    setPreflight(undefined)
    setRestoreConfirmed(false)
    setRestoreError('')
  }

  async function handleCommitRestore() {
    if (!preflight || !restoreConfirmed || committing) return
    setCommitting(true)
    setRestoreError('')
    try {
      const result = await commitRestore(preflight.preflightId, preflight.archiveSha256)
      setRestored(result)
      setPreflight(undefined)
      setRestoreConfirmed(false)
      setApplyRestoredPrefs(Boolean(result.browserSettings))
      void refreshOverview()
    } catch (error) {
      setRestoreError(messageOf(error))
    } finally {
      setCommitting(false)
    }
  }

  async function executeSwitchAndRestart(libraryId: string, browserSettings?: BrowserSettingsSnapshot | null) {
    setSwitchError('')
    setSwitchSuccess('')
    setSwitchingMessage('正在写入切换标记并重启知墨，请稍候…')
    const controller = new AbortController()
    switchAbort.current = controller
    try {
      const currentBrowserSettings = readBrowserSettings()
      const result = await switchLibrary({
        libraryId,
        applyBrowserSettings: applyRestoredPrefs,
        currentBrowserSettings,
        restart: true,
      })
      if (!result.restarting) {
        if (applyRestoredPrefs && browserSettings) applyBrowserSettings(browserSettings)
        setSwitchingMessage('')
        setSwitchSuccess(result.message)
        await refreshOverview()
        return
      }
      setSwitchingMessage('服务正在重启并检查新资料库健康状态…')
      const healthy = await waitForServerHealth(controller.signal)
      if (!healthy) {
        setSwitchingMessage('')
        setSwitchError('等待服务重启超时。如果服务未自动恢复，请在命令行运行 launch.ps1 -Rollback 回到原资料库。')
        return
      }
      const next = await fetchBackupOverview(controller.signal)
      setOverview(next)
      if (next.lastFailure) {
        setSwitchingMessage('')
        setSwitchError(`新资料库健康检查未通过，已自动回退到原资料库：${next.lastFailure.reason}`)
        return
      }
      if (applyRestoredPrefs && (next.pendingBrowserSettings || browserSettings)) {
        applyBrowserSettings(next.pendingBrowserSettings || browserSettings)
        await acknowledgeBrowserSettings().catch(() => undefined)
      }
      setSwitchingMessage('新资料库已就绪，正在刷新页面…')
      window.location.reload()
    } catch (error) {
      setSwitchingMessage('')
      if (!controller.signal.aborted) {
        setSwitchError(messageOf(error))
      }
    } finally {
      if (switchAbort.current === controller) switchAbort.current = null
    }
  }

  async function handleRollback() {
    if (!rollbackConfirmed || locked) return
    setSwitchError('')
    setSwitchSuccess('')
    setSwitchingMessage('正在切回原资料库并重启知墨…')
    const controller = new AbortController()
    switchAbort.current = controller
    try {
      const result = await rollbackLibrary({
        toOriginal: true,
        restorePreviousBrowserSettings: restorePreviousPrefs,
        restart: true,
      })
      if (!result.restarting) {
        if (restorePreviousPrefs && result.appliedBrowserSettings) {
          applyBrowserSettings(result.appliedBrowserSettings)
        }
        setSwitchingMessage('')
        setRollbackConfirmed(false)
        setSwitchSuccess(result.message)
        await refreshOverview()
        return
      }
      setSwitchingMessage('正在等待原资料库启动完成…')
      const healthy = await waitForServerHealth(controller.signal)
      if (!healthy) {
        setSwitchingMessage('')
        setSwitchError('等待服务重启超时，请手动重新打开知墨或运行 launch.ps1 -Rollback。')
        return
      }
      const next = await fetchBackupOverview(controller.signal)
      setOverview(next)
      if (restorePreviousPrefs && (next.pendingBrowserSettings || result.appliedBrowserSettings)) {
        applyBrowserSettings(next.pendingBrowserSettings || result.appliedBrowserSettings)
        await acknowledgeBrowserSettings().catch(() => undefined)
      }
      setSwitchingMessage('已回到原资料库，正在刷新页面…')
      window.location.reload()
    } catch (error) {
      setSwitchingMessage('')
      if (!controller.signal.aborted) {
        setSwitchError(messageOf(error))
      }
    } finally {
      if (switchAbort.current === controller) switchAbort.current = null
    }
  }

  async function handleApplySavedPrefs(settings: BrowserSettingsSnapshot) {
    applyBrowserSettings(settings)
    await acknowledgeBrowserSettings().catch(() => undefined)
    setSwitchSuccess(`已应用阅读偏好（${describeBrowserSettings(settings)}）。刷新页面后生效于全部组件。`)
    void refreshOverview()
  }

  const currentBrowserSummary = describeBrowserSettings(readBrowserSettings())
  const availableBrowserToApply = overview?.pendingBrowserSettings || overview?.savedBrowserSettings

  return (
    <Dialog title="数据与备份" className="bk-dialog" onClose={() => { if (!locked) onClose() }}>
      <nav className="bk-tabs" aria-label="备份功能分区">
        <button type="button" className="bk-tab" aria-pressed={tab === 'create'} disabled={locked}
          onClick={() => setTab('create')}>
          <Archive size={16} /><span>创建完整备份</span>
        </button>
        <button type="button" className="bk-tab" aria-pressed={tab === 'restore'} disabled={locked}
          onClick={() => setTab('restore')}>
          <Upload size={16} /><span>检查与恢复</span>
        </button>
        <button type="button" className="bk-tab" aria-pressed={tab === 'library'} disabled={locked}
          onClick={() => setTab('library')}>
          <RotateCcw size={16} /><span>资料库与回退</span>
        </button>
      </nav>

      <div className="bk-body">
        {loading && <p className="subtle" role="status">正在读取当前资料库状态…</p>}
        {loadError && <Trouble retry={() => void refreshOverview()}>{loadError}</Trouble>}

        {switchingMessage && (
          <section className="bk-wait-box" role="status" aria-live="polite">
            <strong>{switchingMessage}</strong>
            <p className="subtle">切换期间原资料库始终完整保留，请勿关闭窗口。</p>
          </section>
        )}

        {switchError && <Trouble>{switchError}</Trouble>}
        {switchSuccess && <p className="success" role="status"><Check size={16} />{switchSuccess}</p>}
        {!loading && overview?.pendingBrowserSettings && !locked && (
          <div className="bk-notice bk-ok" role="status">
            <SlidersHorizontal size={16} />
            <div style={{ flex: 1 }}>
              <span>检测到新切换资料库附带阅读偏好（{describeBrowserSettings(overview.pendingBrowserSettings)}）。</span>
            </div>
            <button type="button" className="outline"
              onClick={() => void handleApplySavedPrefs(overview.pendingBrowserSettings!)}>
              立即应用
            </button>
          </div>
        )}

        {!loading && overview && tab === 'create' && (
          <>
            <section className="bk-card" aria-label="当前资料库概览">
              <h3><HardDrive size={18} />当前资料库内容</h3>
              <div className="bk-stats">
                <div className="bk-stat"><span>书架读本</span><strong>{overview.stats.groups}</strong></div>
                <div className="bk-stat"><span>划线与笔记</span><strong>{overview.stats.annotations}</strong></div>
                <div className="bk-stat"><span>原稿文件</span><strong>{overview.stats.manuscripts}</strong></div>
                <div className="bk-stat"><span>预计大小</span><strong>{formatBytes(overview.stats.totalEstimatedBytes)}</strong></div>
              </div>
              <p className="subtle">
                含 {overview.stats.publishedGroups} 部已发布读本、{overview.stats.legacyGroups} 部旧书库读本、
                {overview.stats.threads} 段会话、{overview.stats.paragraphEdits} 条本地改写、
                {overview.stats.privateAnnotations} 条私密笔记与 {overview.stats.trashedAnnotations} 条回收站记录。
                {overview.availableDiskBytes !== undefined && ` 磁盘可用空间：${formatBytes(overview.availableDiskBytes)}。`}
              </p>
              <div className="bk-columns">
                <div>
                  <h4>默认包含</h4>
                  <ul className="bk-list">
                    {overview.includedCategories.map(item => <li key={item}>{item}</li>)}
                  </ul>
                </div>
                <div>
                  <h4>自动排除或重建</h4>
                  <ul className="bk-list">
                    {overview.excludedCategories.map(item => <li key={item}>{item}</li>)}
                  </ul>
                </div>
              </div>
              <div className="bk-notice">
                <Info size={16} />
                <span>备份属于用户个人文件，包含原著、会话、私密笔记与回收站；首版不加密，请妥善保管。应用保存的 API 密钥和模型连接配置不会被打包。</span>
              </div>
            </section>

            <section className="bk-card" aria-label="创建完整备份操作">
              <h3><Archive size={18} />创建可校验完整备份</h3>
              <label className="bk-check">
                <input type="checkbox" checked={includeBrowserSettings}
                  disabled={backupJob?.state === 'running' || locked}
                  onChange={event => setIncludeBrowserSettings(event.target.checked)} />
                <span>同时备份当前浏览器阅读偏好（{currentBrowserSummary}）</span>
              </label>

              {overview.busy && (
                <div className="bk-notice bk-warn" role="alert">
                  <AlertTriangle size={16} />
                  <div>
                    <strong>当前有正在执行的任务，暂不能开始快照</strong>
                    <p className="subtle">为避免中断上游请求，请等待当前研究委托或 Agent 对话完成，或手动暂停后再试。</p>
                    {overview.activeTasks.length > 0 && (
                      <ul className="bk-list">
                        {overview.activeTasks.map(task => (
                          <li key={task.id}>《{task.title}》 · 状态：{task.status}（阶段：{task.stage}）</li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              )}

              {backupJob && (
                <div className="bk-progress" role="status">
                  <div className="bk-progress-head">
                    <strong>{backupJob.detail}</strong>
                    <span>{backupJob.progress}%</span>
                  </div>
                  <progress max={100} value={backupJob.progress} aria-label="备份进度" />
                  {backupJob.state === 'ready' && (
                    <p className="subtle">
                      文件：{backupJob.fileName} · 大小：{formatBytes(backupJob.archiveSize)} ·
                      校验和：<code className="bk-code">{backupJob.archiveSha256?.slice(0, 16)}…</code>
                    </p>
                  )}
                </div>
              )}

              {backupError && <Trouble>{backupError}</Trouble>}
              {downloadNotice && <p className="success" role="status"><Check size={16} />{downloadNotice}</p>}

              <div className="bk-actions">
                {backupJob?.state === 'running' ? (
                  <button type="button" className="outline" onClick={() => void handleCancelBackup()}>取消备份</button>
                ) : (
                  <button type="button" className="solid" disabled={overview.busy || overview.maintenance || locked}
                    onClick={() => void handleStartBackup()}>
                    <Archive size={16} />创建完整备份
                  </button>
                )}
                {backupJob?.state === 'ready' && (
                  <>
                    <button type="button" className="solid" disabled={downloading || locked}
                      onClick={() => void handleDownloadBackup()}>
                      <Download size={16} />{downloading ? '正在保存…' : '下载备份文件'}
                    </button>
                    <button type="button" className="quiet" disabled={downloading || locked}
                      onClick={() => void handleDiscardBackup()}>清理临时归档</button>
                  </>
                )}
                <button type="button" className="quiet" disabled={locked} onClick={() => void refreshOverview()}>
                  <RefreshCw size={15} />刷新状态
                </button>
              </div>
            </section>
          </>
        )}

        {!loading && overview && tab === 'restore' && (
          <>
            <section className="bk-card" aria-label="检查备份文件">
              <h3><ShieldCheck size={18} />检查备份文件</h3>
              <p className="subtle">选择由知墨创建的 <code className="bk-code">.zmbak</code> 归档。系统会流式校验完整性、数据库结构、引文与笔记，不会改动当前资料库。</p>
              <div
                className={`bk-dropzone ${dragging ? 'bk-dragging' : ''}`}
                onDragOver={event => { event.preventDefault(); setDragging(true) }}
                onDragLeave={() => setDragging(false)}
                onDrop={handleDrop}
              >
                <input
                  id={fileInputId}
                  ref={fileInputRef}
                  className="bk-file-input"
                  type="file"
                  accept=".zmbak,application/octet-stream"
                  disabled={checking || committing || locked}
                  onChange={event => {
                    const file = event.target.files?.[0]
                    if (file) void handlePreflightFile(file)
                  }}
                />
                <div className="bk-actions">
                  <button type="button" className="outline" disabled={checking || committing || locked}
                    onClick={() => fileInputRef.current?.click()}>
                    <Upload size={16} />{checking ? '正在校验备份…' : '选择备份文件检查'}
                  </button>
                  {checking && (
                    <button type="button" className="quiet" onClick={() => void handleCancelPreflight()}>取消检查</button>
                  )}
                </div>
                <p className="subtle">也可直接把 <code className="bk-code">.zmbak</code> 文件拖放到此处。</p>
              </div>
              {checking && <p className="subtle" role="status">正在流式上传并核验文件清单、SHA-256、数据库与笔记位置…</p>}
              {restoreError && <Trouble>{restoreError}</Trouble>}
            </section>

            {preflight && (
              <section className="bk-card" aria-label="预检结果与恢复确认">
                <h3><ShieldCheck size={18} />校验通过 · 核对恢复内容</h3>
                <div className="bk-notice bk-ok" role="status">
                  <Check size={16} />
                  <span>归档结构、SHA-256 校验和、SQLite 完整性与外键关系均已通过预检。</span>
                </div>

                <dl className="bk-meta-grid">
                  <div><dt>备份文件</dt><dd>{preflight.fileName}（{formatBytes(preflight.archiveSize)}）</dd></div>
                  <div><dt>创建时间</dt><dd>{formatTime(preflight.manifest.createdAt)}</dd></div>
                  <div><dt>格式与应用版本</dt><dd>v{preflight.manifest.formatVersion} · {preflight.manifest.appVersion}</dd></div>
                  <div><dt>文件指纹（SHA-256）</dt><dd><code className="bk-code">{preflight.archiveSha256.slice(0, 24)}…</code></dd></div>
                  <div><dt>预计恢复占用</dt><dd>{formatBytes(preflight.requiredDiskBytes)}</dd></div>
                  <div><dt>磁盘可用空间</dt><dd>{formatBytes(preflight.availableDiskBytes)}</dd></div>
                </dl>

                <div>
                  <h4>当前资料库与备份对比</h4>
                  <table className="bk-diff-table">
                    <thead>
                      <tr><th>项目</th><th>当前资料库</th><th>备份内容</th></tr>
                    </thead>
                    <tbody>
                      <tr><td>书架读本</td><td>{preflight.diff.currentGroups}</td><td>{preflight.diff.backupGroups}</td></tr>
                      <tr><td>划线与笔记</td><td>{preflight.diff.currentAnnotations}</td><td>{preflight.diff.backupAnnotations}</td></tr>
                      <tr><td>对话会话</td><td>{preflight.diff.currentThreads}</td><td>{preflight.diff.backupThreads}</td></tr>
                      <tr><td>编书委托</td><td>{preflight.diff.currentCommissions}</td><td>{preflight.diff.backupCommissions}</td></tr>
                    </tbody>
                  </table>
                </div>

                {(preflight.diff.addedTitles.length > 0 || preflight.diff.onlyInCurrentTitles.length > 0) && (
                  <div className="bk-tags">
                    {preflight.diff.addedTitles.map(title => (
                      <span className="bk-tag bk-tag-accent" key={`add-${title}`}>备份新增：《{title}》</span>
                    ))}
                    {preflight.diff.onlyInCurrentTitles.map(title => (
                      <span className="bk-tag" key={`cur-${title}`}>仅原库存在：《{title}》</span>
                    ))}
                  </div>
                )}

                {preflight.browserSettings && (
                  <p className="subtle">包含浏览器阅读偏好：{describeBrowserSettings(preflight.browserSettings)}</p>
                )}

                {preflight.pausedOnRestore.length > 0 && (
                  <div className="bk-notice">
                    <Info size={16} />
                    <div>
                      <strong>以下 {preflight.pausedOnRestore.length} 项任务将在恢复后自动保持暂停</strong>
                      <ul className="bk-list">
                        {preflight.pausedOnRestore.map(item => (
                          <li key={item.id}>
                            《{item.title}》{item.hadPendingRequest ? '（含未确认请求，需先配置模型后再决定是否重试）' : '（不会自动发出模型或 OCR 请求）'}
                          </li>
                        ))}
                      </ul>
                    </div>
                  </div>
                )}

                {preflight.unlocatableAnnotations.length > 0 && (
                  <details className="bk-details" open>
                    <summary>未能精确重挂的划线或笔记（{preflight.unlocatableAnnotations.length} 条）</summary>
                    <ul>
                      {preflight.unlocatableAnnotations.map(item => (
                        <li key={`${item.groupId}-${item.id}`}>
                          <strong>《{item.groupTitle}》</strong> · {item.private ? '私密记录（内容已隐藏）' : (item.excerpt || '无摘录')} — {item.reason}
                        </li>
                      ))}
                    </ul>
                  </details>
                )}

                {preflight.warnings.length > 0 && (
                  <div className="bk-notice bk-warn">
                    <AlertTriangle size={16} />
                    <ul className="bk-list">
                      {preflight.warnings.map((warning, idx) => <li key={idx}>{warning}</li>)}
                    </ul>
                  </div>
                )}

                <div className="bk-notice bk-warn">
                  <ShieldAlert size={16} />
                  <span>{preflight.reconfigureModelNotice}</span>
                </div>

                <label className="bk-check">
                  <input type="checkbox" checked={restoreConfirmed} disabled={committing || locked}
                    onChange={event => setRestoreConfirmed(event.target.checked)} />
                  <span>我已核对以上差异与提示，确认将此备份恢复到新的独立隔离目录（原资料库完整保留，不会被覆盖）。</span>
                </label>

                <div className="bk-actions">
                  <button type="button" className="solid" disabled={!restoreConfirmed || committing || overview.busy || locked}
                    onClick={() => void handleCommitRestore()}>
                    <FolderCheck size={16} />{committing ? '正在恢复到新目录…' : '确认恢复到新资料库'}
                  </button>
                  <button type="button" className="quiet" disabled={committing || locked}
                    onClick={() => void handleCancelPreflight()}>取消</button>
                </div>
              </section>
            )}

            {restored && (
              <section className="bk-card" aria-label="恢复完成与切换">
                <h3><FolderCheck size={18} />新资料库已准备就绪</h3>
                <div className="bk-notice bk-ok" role="status">
                  <Check size={16} />
                  <span>已独立恢复到隔离目录（标识：<code className="bk-code">{restored.libraryId}</code>），并通过迁移与完整性验证。原资料库未作任何修改。</span>
                </div>

                {restored.browserSettings && (
                  <label className="bk-check">
                    <input type="checkbox" checked={applyRestoredPrefs} disabled={locked}
                      onChange={event => setApplyRestoredPrefs(event.target.checked)} />
                    <span>切换后应用备份中的阅读偏好（{describeBrowserSettings(restored.browserSettings)}）</span>
                  </label>
                )}

                {restored.canSwitch ? (
                  <>
                    <p className="subtle">点击“切换并重启”后，知墨将切换到新资料库并执行启动健康检查；若启动或健康检查失败，将自动回退到原资料库。</p>
                    <div className="bk-actions">
                      <button type="button" className="solid" disabled={overview.busy || locked}
                        onClick={() => void executeSwitchAndRestart(restored.libraryId, restored.browserSettings)}>
                        <RefreshCw size={16} />切换并重启
                      </button>
                      <button type="button" className="outline" disabled={locked} onClick={() => setRestored(undefined)}>
                        暂不切换
                      </button>
                    </div>
                  </>
                ) : (
                  <div className="bk-notice bk-warn">
                    <AlertTriangle size={16} />
                    <span>{restored.customDirHint}</span>
                  </div>
                )}
              </section>
            )}
          </>
        )}

        {!loading && overview && tab === 'library' && (
          <>
            <section className="bk-card" aria-label="当前运行资料库">
              <h3><HardDrive size={18} />当前资料库状态</h3>
              <p className="subtle">
                {overview.customDir
                  ? '当前通过环境变量 ZHIMO_DATA_DIR 指定固定资料库目录。此模式下所有测试或自定义安装均不会改动默认用户目录。'
                  : overview.switchedFromOriginal
                    ? `当前正在使用恢复后的独立资料库（${overview.activeLibraryId || '已切换'}），切换时间：${formatTime(overview.switchedAt)}。原资料库仍完整保留。`
                    : '当前正在使用默认原资料库。'}
              </p>

              {overview.lastFailure && (
                <div className="bk-notice bk-warn" role="alert">
                  <AlertTriangle size={16} />
                  <span>最近一次切换未通过健康检查（{formatTime(overview.lastFailure.at)}），已自动回退：{overview.lastFailure.reason}</span>
                </div>
              )}

              {overview.canRollback && (
                <div className="bk-card">
                  <h4>回到原资料库</h4>
                  <p className="subtle">切回原资料库会重启知墨服务，当前恢复出来的隔离目录仍会保留。</p>
                  {overview.previousBrowserSettings && (
                    <label className="bk-check">
                      <input type="checkbox" checked={restorePreviousPrefs} disabled={locked}
                        onChange={event => setRestorePreviousPrefs(event.target.checked)} />
                      <span>同时恢复切换前的浏览器阅读偏好（{describeBrowserSettings(overview.previousBrowserSettings)}）</span>
                    </label>
                  )}
                  <label className="bk-check">
                    <input type="checkbox" checked={rollbackConfirmed} disabled={locked}
                      onChange={event => setRollbackConfirmed(event.target.checked)} />
                    <span>确认回到原资料库并重启知墨</span>
                  </label>
                  <div className="bk-actions">
                    <button type="button" className="solid" disabled={!rollbackConfirmed || overview.busy || locked}
                      onClick={() => void handleRollback()}>
                      <RotateCcw size={16} />回到原资料库
                    </button>
                  </div>
                </div>
              )}
            </section>

            {availableBrowserToApply && (
              <section className="bk-card" aria-label="浏览器阅读偏好">
                <h3><SlidersHorizontal size={18} />备份中的阅读偏好</h3>
                <p className="subtle">检测到当前资料库附带了阅读偏好：{describeBrowserSettings(availableBrowserToApply)}。</p>
                <div className="bk-actions">
                  <button type="button" className="outline" disabled={locked}
                    onClick={() => void handleApplySavedPrefs(availableBrowserToApply)}>
                    应用到当前浏览器
                  </button>
                </div>
              </section>
            )}

            <section className="bk-card" aria-label="已恢复的独立资料库列表">
              <h3><FolderCheck size={18} />已恢复的独立资料库</h3>
              {overview.restoredLibraries.length === 0 ? (
                <p className="subtle">尚无已恢复的独立资料库。在“检查与恢复”中核验备份并确认恢复后，会显示在此处。</p>
              ) : (
                <ul className="bk-item-list">
                  {overview.restoredLibraries.map(item => (
                    <li key={item.id}>
                      <div className="bk-item-info">
                        <strong>{item.id}{item.active ? '（当前使用中）' : ''}</strong>
                        <small>
                          恢复于 {formatTime(item.createdAt)} · {item.groups} 部读本 · {item.annotations} 条笔记
                          {item.archiveSha256 && ` · 指纹 ${item.archiveSha256.slice(0, 12)}…`}
                        </small>
                      </div>
                      {!item.active && overview.canSwitch && (
                        <button type="button" className="outline" disabled={overview.busy || locked}
                          onClick={() => void executeSwitchAndRestart(item.id)}>
                          切换并重启
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              <p className="subtle">
                如遇异常无法打开界面，可在知墨目录运行 <code className="bk-code">.\launch.ps1 -Rollback</code> 直接切回原资料库。
              </p>
            </section>
          </>
        )}
      </div>
    </Dialog>
  )
}
