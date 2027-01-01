import { useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react'
import { autoUpdate, computePosition, flip, offset, shift, size } from '@floating-ui/dom'
import './composer-popup.css'

export function ComposerPopup({ anchor, close, label, children, className = '', focus = true }: {
  anchor: RefObject<HTMLElement | null>
  close(): void
  label: string
  children: ReactNode
  className?: string
  focus?: boolean
}) {
  const ref = useRef<HTMLDivElement>(null)
  const dismiss = useRef(close)
  dismiss.current = close
  useLayoutEffect(() => {
    const trigger = anchor.current
    const panel = ref.current
    if (!trigger || !panel) return
    panel.showPopover()
    const update = () => {
      void computePosition(trigger, panel, {
        strategy: 'fixed', placement: 'top-start',
        middleware: [offset(8), flip({ padding: 10 }), shift({ padding: 10 }),
          size({ padding: 10, apply({ availableHeight }) {
            panel.style.maxHeight = Math.max(80, availableHeight) + 'px'
          } })],
      }).then(({ x, y }) => {
        Object.assign(panel.style, { left: x + 'px', top: y + 'px', visibility: 'visible' })
        if (focus && panel.isConnected && document.activeElement === trigger) {
          panel.querySelector<HTMLElement>('input[type=search],button[aria-checked=true]')?.focus({ preventScroll: true })
        }
      })
    }
    const stop = autoUpdate(trigger, panel, update)
    const outside = (event: Event) => {
      if (!panel.contains(event.target as Node) && !trigger.contains(event.target as Node)) dismiss.current()
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return
      event.stopPropagation()
      event.preventDefault()
      dismiss.current()
      trigger.focus({ preventScroll: true })
    }
    document.addEventListener('keydown', escape, true)
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('focusin', outside, true)
    return () => {
      stop()
      document.removeEventListener('keydown', escape, true)
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('focusin', outside, true)
      if (panel.matches(':popover-open')) panel.hidePopover()
    }
  }, [anchor, focus])
  return <div ref={ref} popover="manual" className={'composer-popup ' + className}
    role="dialog" aria-label={label} onKeyDown={event => event.stopPropagation()}>{children}</div>
}
