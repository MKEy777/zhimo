import DOMPurify from 'dompurify'
import katex from 'katex'

const MERMAID_CONFIGURATION = /^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)|%%\{[\s\S]*?\}%%/g
const MERMAID_INTERACTION = /^[ \t]*click[ \t].*$/gim
const MERMAID_IMAGE = /@\{[^}]*\bimg["']?\s*:[^}]*\}/gi
const RESOURCE_FUNCTION = /\b(?:url|image(?:-set)?|src|cross-fade)\s*\([^)]*\)/gi
const LOCAL_FRAGMENT = /^url\(\s*(?:#[\w-]+|"#[\w-]+"|'#[\w-]+')\s*\)$/i

function stripExternalCss(value: string) {
  return value.replace(/\\[\da-f]{1,6}(?:\r\n|[\t\n\r\f ])?|\\[^\r\n]/gi, '').replace(RESOURCE_FUNCTION, match =>
    LOCAL_FRAGMENT.test(match) ? match : '',
  ).replace(/@import\b[^;{}]*/gi, '')
}

let mermaidSequence = 0
let cachedMermaidPlugin: Promise<ReturnType<typeof import('@streamdown/mermaid')['createMermaidPlugin']>> | undefined

async function getMermaidPlugin() {
  if (!cachedMermaidPlugin) {
    cachedMermaidPlugin = import('@streamdown/mermaid').then(({ createMermaidPlugin }) =>
      createMermaidPlugin({
        config: {
          startOnLoad: false,
          securityLevel: 'strict',
          suppressErrorRendering: true,
          htmlLabels: false,
          flowchart: { htmlLabels: false },
          maxTextSize: 20_000,
          maxEdges: 120,
          theme: 'neutral',
          fontFamily: 'var(--sans, system-ui, sans-serif)',
        },
      }),
    ).catch(error => {
      cachedMermaidPlugin = undefined
      throw error
    })
  }
  return cachedMermaidPlugin
}

export function sanitizeMermaidSource(source: string): string {
  return source
    .trim()
    .replace(MERMAID_CONFIGURATION, '')
    .replace(MERMAID_INTERACTION, '')
    .replace(MERMAID_IMAGE, '')
    .replace(/<\/?[a-z][^<>]*>/gi, '')
    .replace(/^[ \t]*(?:classDef|style|linkStyle)[ \t]+.*$/gim, stripExternalCss)
    .trim()
}

export function sanitizeMermaidSvg(svg: string): string {
  const clean = DOMPurify.sanitize(svg, {
    USE_PROFILES: { svg: true, svgFilters: true },
    FORBID_TAGS: [
      'script', 'foreignObject', 'iframe', 'object', 'embed',
      'image', 'a', 'link', 'meta', 'audio', 'video', 'form', 'input', 'button',
    ],
    FORBID_ATTR: [
      'href', 'xlink:href', 'src', 'srcset', 'data', 'action', 'formaction',
      'onload', 'onerror', 'onclick', 'onmouseover', 'onfocus', 'onblur',
    ],
    ALLOW_DATA_ATTR: false,
  })

  const doc = new DOMParser().parseFromString(clean, 'image/svg+xml')
  const root = doc.querySelector('svg')
  if (!root) return ''
  for (const el of [root, ...root.querySelectorAll('*')]) {
    if (el.localName === 'style' && el.textContent) el.textContent = stripExternalCss(el.textContent)
    for (const attr of Array.from(el.attributes)) {
      const safe = stripExternalCss(attr.value)
      if (safe !== attr.value) el.setAttribute(attr.name, safe)
    }
  }
  return new XMLSerializer().serializeToString(root)
}

export async function renderSafeMermaid(source: string): Promise<string> {
  const safeSource = sanitizeMermaidSource(source)
  if (!safeSource) throw new Error('图示内容为空。')
  if (safeSource.length > 20_000) throw new Error('图示源码超过本地渲染上限。')
  const plugin = await getMermaidPlugin()
  const instance = plugin.getMermaid({
    startOnLoad: false,
    securityLevel: 'strict',
    suppressErrorRendering: true,
    htmlLabels: false,
    flowchart: { htmlLabels: false },
  })
  const id = `zhimo-mmd-${++mermaidSequence}-${Date.now()}`
  const { svg } = await instance.render(id, safeSource)
  const sanitized = sanitizeMermaidSvg(svg)
  if (!sanitized) throw new Error('未能安全渲染该图示。')
  return sanitized
}

export function sanitizeMathHtml(html: string): string {
  return DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true, mathMl: true, svg: true },
    FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'img', 'image', 'a', 'form', 'input', 'link', 'meta'],
    FORBID_ATTR: ['href', 'xlink:href', 'src', 'srcset', 'action', 'formaction', 'onload', 'onerror', 'onclick'],
    ALLOW_DATA_ATTR: false,
  })
}

export function renderKatexSafe(tex: string, displayMode = true): string {
  const raw = katex.renderToString(tex, {
    displayMode,
    trust: false,
    strict: 'ignore',
    throwOnError: false,
    errorColor: 'var(--seal, #943d30)',
  })
  return sanitizeMathHtml(raw)
}

export async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Fallback below when clipboard permission is unavailable.
  }
  if (typeof document === 'undefined') return false
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.opacity = '0'
    area.style.pointerEvents = 'none'
    document.body.appendChild(area)
    area.select()
    const ok = document.execCommand('copy')
    area.remove()
    return ok
  } catch {
    return false
  }
}

export function downloadCsv(csv: string, filename = 'table.csv'): void {
  const safeName = filename.replace(/[\\/:*?"<>|]+/g, '_').trim() || 'table.csv'
  const finalName = safeName.endsWith('.csv') ? safeName : `${safeName}.csv`
  const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = finalName
  link.style.display = 'none'
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
