import { useEffect, useState, type ComponentType, type ReactNode } from 'react'

/** Start loading after the feature is opened. Share successful loads without retaining a failed promise. */
export function deferredComponent<Props extends object>(
  load: () => Promise<{ default: ComponentType<Props> }>,
  name: string,
) {
  let loaded: ComponentType<Props> | undefined
  let pending: ReturnType<typeof load> | undefined

  return function Deferred({ loadFrame, ...props }: Props & { loadFrame?: (content: ReactNode) => ReactNode }) {
    const [component, setComponent] = useState(() => loaded)
    const [attempt, setAttempt] = useState(0)
    const [failed, setFailed] = useState(false)

    useEffect(() => {
      if (component) return
      if (loaded) { setComponent(() => loaded); return }
      const request = pending ??= load()
      let active = true
      request.then(({ default: Feature }) => {
        loaded = Feature
        if (pending === request) pending = undefined
        if (active) setComponent(() => Feature)
      }, () => {
        if (pending === request) pending = undefined
        if (active) setFailed(true)
      })
      return () => { active = false }
    }, [attempt, component])

    if (component) {
      const Feature = component
      return <Feature {...props as Props} />
    }
    const status = failed
      ? <div className="deferred-status trouble" role="alert">
        <span>{name}加载失败。</span>
        <button type="button" className="quiet" onClick={() => { setFailed(false); setAttempt(value => value + 1) }}>重试</button>
        {/* Browsers can retain failed module fetches for the lifetime of a document. */}
        <button type="button" className="quiet" onClick={() => window.location.reload()}>重新载入页面</button>
      </div>
      : <p className="deferred-status" role="status">正在打开{name}…</p>
    return loadFrame ? loadFrame(status) : status
  }
}
