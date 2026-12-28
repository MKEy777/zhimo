import type { PhrasingContent, RootContent } from 'mdast'
import { remark } from 'remark'
import remarkGfm from 'remark-gfm'
import type { Inspection, SourceBlock } from '../../shared/commission.js'
import { decodeText } from './decode.js'
import { htmlBlocks } from './markup.js'
import { joinWrappedLines } from './text.js'

function inline(nodes: PhrasingContent[]): string {
  let output = ''
  let hiddenTag: string | undefined
  for (const node of nodes) {
    if (hiddenTag) {
      if (node.type === 'html' && new RegExp(`</${hiddenTag}\\s*>`, 'i').test(node.value)) hiddenTag = undefined
      continue
    }
    switch (node.type) {
      case 'text': output += joinWrappedLines(node.value); break
      case 'inlineCode': output += node.value; break
      case 'break': output += '\n'; break
      case 'footnoteReference': output += `[^${node.label ?? node.identifier}]`; break
      case 'image':
      case 'imageReference': output += node.alt ?? ''; break
      case 'html': {
        const tag = node.value.match(/^\s*<(script|style|template|noscript|iframe|object)\b/i)?.[1]?.toLowerCase()
        if (tag && !new RegExp(`</${tag}\\s*>`, 'i').test(node.value)) hiddenTag = tag
        else if (/^<br\b/i.test(node.value)) output += '\n'
        else output += htmlBlocks(node.value).blocks.map((block) => block.text).join('\n')
        break
      }
      default:
        if ('children' in node) output += inline(node.children)
    }
  }
  return output
}

export function inspectMarkdown(bytes: Uint8Array, fallback: string): Inspection {
  const root = remark().use(remarkGfm).parse(decodeText(bytes))
  const blocks: SourceBlock[] = []
  let title: string | undefined
  const append = (text: string, line?: number, label?: string) => {
    if (text.trim()) blocks.push({ text, line, label: label || (line === undefined ? undefined : `第 ${line} 行`) })
  }
  const visit = (node: RootContent, footnote?: string, depth = 0) => {
    if (depth > 256) throw new Error('Markdown 的嵌套层级过深，无法安全读取。')
    const line = node.position?.start.line
    switch (node.type) {
      case 'heading': {
        const text = inline(node.children).trim()
        title ||= text
        append(text, line, text)
        break
      }
      case 'paragraph': append(inline(node.children), line, footnote); break
      case 'code': append(node.value, line, footnote); break
      case 'table':
        for (const row of node.children) {
          append(row.children.map((cell) => inline(cell.children)).join(' | '), row.position?.start.line, footnote)
        }
        break
      case 'html':
        for (const block of htmlBlocks(node.value).blocks) {
          append(block.text, line === undefined ? undefined : line + (block.line ?? 1) - 1, block.heading ? block.text : footnote)
        }
        break
      case 'footnoteDefinition':
        for (const child of node.children) visit(child, `脚注 ${node.label ?? node.identifier}`, depth + 1)
        break
      case 'blockquote':
      case 'list':
      case 'listItem':
        for (const child of node.children) visit(child, footnote, depth + 1)
        break
    }
  }
  for (const node of root.children) visit(node)
  return { title: title || fallback, author: '', format: 'md', blocks, issues: [] }
}
