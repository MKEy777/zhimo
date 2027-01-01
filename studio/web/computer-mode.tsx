import { useEffect, useRef, useState } from 'react'
import { Circle, Hand, LockKeyhole, ShieldAlert, ShieldCheck } from 'lucide-react'
import type { ComputerApproval, ComputerMode } from '../shared/agent-provider'
import { controlCodexTurn, messageOf, type CodexTurnControl } from './api'
import { ComposerPopup } from './composer-popup'
import { Dialog, Trouble } from './ui'

const modes = [
  { value: 'readonly', label: '只读', icon: LockKeyhole, hint: '仅使用知墨授权的阅读工具' },
  { value: 'ask', label: '请求批准', icon: Hand, hint: '允许在项目内执行命令，越界时询问你' },
  { value: 'review', label: '替我批准', icon: ShieldCheck, hint: '由 Codex 自动审查越界请求' },
  { value: 'full', label: '完全访问', icon: ShieldAlert, hint: '允许本机文件和网络访问，不再请求批准' },
] as const

export function useComputer() {
  const [mode, setMode] = useState<ComputerMode>('readonly')
  const [fast, setFast] = useState(false)
  const [pending, setPending] = useState<Array<{ approval: ComputerApproval; turn: CodexTurnControl }>>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  function request(approval: ComputerApproval, turn: CodexTurnControl) {
    setPending(items => [...items, { approval, turn }])
  }
  function clear() { setPending([]); setError('') }
  function reset() { setMode('readonly'); setFast(false) }
  async function decide(allow: boolean) {
    if (!pending.length || busy) return
    const { approval, turn } = pending[0]
    setBusy(true)
    setError('')
    try {
      await controlCodexTurn(turn, { action: 'approval', id: approval.id, allow })
      setPending(items => items.filter(item => item.approval.id !== approval.id))
    } catch (failure) { setError(messageOf(failure)) }
    finally { setBusy(false) }
  }
  return { mode, setMode, fast, setFast, reset, request, clear, approval: pending[0]?.approval, busy, error, decide,
    options: { ...(mode !== 'readonly' && { mode }), ...(fast && { fast }) } }
}

type Computer = ReturnType<typeof useComputer>

export function ApprovalPrompt({ computer }: { computer: Computer }) {
  const item = computer.approval
  if (!item) return null
  return <Dialog title="Codex 请求批准" className="computer-confirm" onClose={() => void computer.decide(false)}>
    <section>
      <strong>{{ command: '执行命令', file: '修改文件', permissions: '申请本轮权限' }[item.kind]}</strong>
      {item.reason && <p>{item.reason}</p>}
      <pre>{item.detail}</pre>
      {computer.error && <Trouble>{computer.error}</Trouble>}
      <div className="form-buttons">
        <button className="outline" type="button" disabled={computer.busy} onClick={() => void computer.decide(false)}>拒绝</button>
        <button className="solid" type="button" disabled={computer.busy} onClick={() => void computer.decide(true)}>批准本次</button>
      </div>
    </section>
  </Dialog>
}

export function ModeButton({ computer, disabled }: { computer: Computer; disabled: boolean }) {
  const anchor = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [confirm, setConfirm] = useState(false)
  useEffect(() => { if (disabled) setOpen(false) }, [disabled])
  const current = modes.find(item => item.value === computer.mode)!
  return <>
    <button type="button" ref={anchor} className="mode-button" aria-expanded={open} data-mode={current.value}
      aria-haspopup="dialog" aria-label={'电脑权限：' + current.label} title={current.label} onClick={() => setOpen(!open)} disabled={disabled}>
      <current.icon size={16} /><span>{current.label}</span>
    </button>
    {open && <ComposerPopup anchor={anchor} close={() => setOpen(false)} label="电脑权限" className="mode-popup">
      <div role="radiogroup" aria-label="权限模式">
        {modes.map(item => <button type="button" role="radio" aria-checked={current === item}
          key={item.value} data-mode={item.value} title={item.hint} onClick={() => {
            setOpen(false)
            if (item.value === 'full' && current !== item) setConfirm(true)
            else {
              computer.setMode(item.value)
              anchor.current?.focus({ preventScroll: true })
            }
          }}>
          <Circle size={8} fill="currentColor" style={{ visibility: current === item ? 'visible' : 'hidden' }} />
          <item.icon size={16} />{item.label}
        </button>)}
      </div>
    </ComposerPopup>}
    {confirm && <Dialog title="允许 Codex 完全访问这台电脑？" className="computer-confirm" onClose={() => setConfirm(false)}>
      <section><p>本次对话中，Codex 可在项目外执行命令、读写文件和联网，无需逐次批准。新对话恢复只读。</p>
        <div className="form-buttons">
          <button type="button" className="outline" onClick={() => setConfirm(false)}>取消</button>
          <button type="button" className="solid" onClick={() => { computer.setMode('full'); setConfirm(false) }}>允许完全访问</button>
        </div>
      </section>
    </Dialog>}
  </>
}
