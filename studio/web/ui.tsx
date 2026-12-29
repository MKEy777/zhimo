import { useEffect, useId, useRef } from 'react'
import type { ReactNode } from 'react'
import { X } from 'lucide-react'

export function Seal({ className = '' }: { className?: string }) {
  return <img className={`seal ${className}`} src="/seal.svg" alt="" width={38} height={38} />
}

export function Brand() {
  return <a className="brand" href="#" aria-label="知墨书架"><Seal /><span>知墨</span></a>
}

export function Trouble({ children, retry }: { children: ReactNode; retry?: () => void }) {
  return <div className="trouble" role="alert"><span>{children}</span>{retry && <button className="quiet" onClick={retry}>重试</button>}</div>
}

export function Dialog({ title, children, onClose, className = '', suspended = false }: {
  title: string; children: ReactNode; onClose: () => void; className?: string; suspended?: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  const callback = useRef(onClose)
  callback.current = onClose
  useEffect(() => {
    if (suspended) return
    const dialog = ref.current
    const trigger = document.activeElement
    dialog?.showModal()
    return () => {
      dialog?.close()
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true })
    }
  }, [suspended])
  return <dialog className={`panel-dialog ${className}`} ref={ref} aria-labelledby={titleId}
    onCancel={event => { event.preventDefault(); event.stopPropagation(); callback.current() }}>
    <header className="dialog-bar">
      <h2 id={titleId}>{title}</h2>
      <button type="button" className="icon-btn" aria-label={`关闭${title}`} onClick={onClose}><X size={20} /></button>
    </header>
    {children}
  </dialog>
}
