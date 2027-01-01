import { useEffect, useId, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'

export type ComposerMenuItem = {
  key: string
  label: string
  hint?: string
  icon: ReactNode
  disabled?: boolean
  onSelect: () => void
}

export type ComposerMenuSection = { key: string; label?: string; items: ComposerMenuItem[] }

/** Small popover menu anchored above a composer button. Closes on Esc, Tab and outside pointer. */
export function ComposerMenu({
  label,
  className,
  buttonClassName,
  disabled,
  sections,
  children,
}: {
  label: string
  className: string
  buttonClassName: string
  disabled?: boolean
  sections: ComposerMenuSection[]
  children: ReactNode
}) {
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const menuId = useId()
  const visible = sections.filter(section => section.items.length)

  useEffect(() => {
    if (disabled) setOpen(false)
  }, [disabled])

  useEffect(() => {
    if (!open) return
    const onPointer = (event: PointerEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) setOpen(false)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      setOpen(false)
      buttonRef.current?.focus({ preventScroll: true })
    }
    document.addEventListener('pointerdown', onPointer, true)
    document.addEventListener('keydown', onKey, true)
    requestAnimationFrame(() => items()[0]?.focus({ preventScroll: true }))
    return () => {
      document.removeEventListener('pointerdown', onPointer, true)
      document.removeEventListener('keydown', onKey, true)
    }
  }, [open])

  function items() {
    return Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [])
  }

  function onMenuKey(event: ReactKeyboardEvent<HTMLDivElement>) {
    const list = items()
    if (!list.length) return
    const at = list.indexOf(document.activeElement as HTMLButtonElement)
    let next: number | undefined
    if (event.key === 'ArrowDown') next = at < 0 ? 0 : (at + 1) % list.length
    else if (event.key === 'ArrowUp') next = at <= 0 ? list.length - 1 : at - 1
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = list.length - 1
    else if (event.key === 'Tab') {
      setOpen(false)
      return
    }
    if (next === undefined) return
    event.preventDefault()
    list[next].focus({ preventScroll: true })
  }

  function choose(item: ComposerMenuItem) {
    setOpen(false)
    buttonRef.current?.focus({ preventScroll: true })
    item.onSelect()
  }

  if (!visible.length) return null
  return (
    <div className={`composer-menu ${className}`} ref={wrapRef}>
      <button
        ref={buttonRef}
        type="button"
        className={`composer-menu-button ${buttonClassName}`}
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        disabled={disabled}
        onClick={() => setOpen(current => !current)}
        onKeyDown={event => {
          if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && !open) {
            event.preventDefault()
            setOpen(true)
          }
        }}
      >
        {children}
      </button>
      {open && (
        <div
          ref={menuRef}
          id={menuId}
          className="composer-popover"
          role="menu"
          aria-label={label}
          onKeyDown={onMenuKey}
        >
          {visible.map(section => (
            <div className="composer-menu-section" role="group" aria-label={section.label} key={section.key}>
              {section.label && (
                <div className="composer-menu-label" aria-hidden="true">
                  {section.label}
                </div>
              )}
              {section.items.map(item => (
                <button
                  type="button"
                  role="menuitem"
                  key={item.key}
                  disabled={item.disabled}
                  onClick={() => choose(item)}
                >
                  <span className="composer-menu-icon" aria-hidden="true">
                    {item.icon}
                  </span>
                  <span className="composer-menu-text">
                    <span>{item.label}</span>
                    {item.hint && <small>{item.hint}</small>}
                  </span>
                </button>
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
