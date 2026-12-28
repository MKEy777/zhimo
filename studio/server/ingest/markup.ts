import { defaultTreeAdapter as tree, parse } from 'parse5'
import type { DefaultTreeAdapterTypes as Html } from 'parse5'
import type { Inspection } from '../../shared/commission.js'
import { decodeText } from './decode.js'
import { joinWrappedLines } from './text.js'

type MarkupNode = {
  tag?: string
  value?: string
  hidden?: boolean
  line?: number
  textNode?: Text
  children?: MarkupNode[]
}

type MarkupBlock = { text: string; line?: number; heading: boolean; start?: Text; end?: Text }

const skip = new Set(['head', 'script', 'style', 'template', 'noscript', 'iframe', 'object', 'embed'])
const boundary = new Set([
  'address', 'article', 'aside', 'blockquote', 'caption', 'dd', 'details', 'div', 'dl', 'dt', 'fieldset',
  'figcaption', 'figure', 'footer', 'form', 'header', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre',
  'section', 'summary', 'table', 'tbody', 'td', 'th', 'thead', 'tfoot', 'tr', 'ul',
])

function checkDepth(depth: number): void {
  if (depth > 256) throw new Error('书稿的标记嵌套过深，无法安全读取。')
}

function fromHtml(node: Html.Node, depth = 0): MarkupNode {
  checkDepth(depth)
  const line = node.sourceCodeLocation?.startLine
  if (tree.isTextNode(node)) return { value: node.value, line }
  if (!tree.isElementNode(node)) return {}
  const tag = tree.getTagName(node).toLowerCase()
  const hidden = node.attrs.some(({ name }) => name === 'hidden')
  return {
    tag, hidden, line,
    children: hidden || skip.has(tag) ? [] : tree.getChildNodes(node).map((child) => fromHtml(child, depth + 1)),
  }
}

function fromDom(node: Node, depth = 0): MarkupNode {
  checkDepth(depth)
  if (node.nodeType === 3 || node.nodeType === 4) return { value: node.nodeValue ?? '', textNode: node as Text }
  if (node.nodeType !== 1) return {}
  const element = node as Element
  const tag = element.localName.toLowerCase()
  const hidden = element.hasAttribute('hidden')
  return {
    tag, hidden,
    children: hidden || skip.has(tag) ? [] : Array.from(node.childNodes, (child) => fromDom(child, depth + 1)),
  }
}

function flatten(root: MarkupNode): MarkupBlock[] {
  const blocks: MarkupBlock[] = []
  let pieces: string[] = ['']
  let start: Text | undefined
  let end: Text | undefined
  let firstLine: number | undefined
  let heading = false
  let preformatted = false
  const flush = () => {
    const text = preformatted
      ? pieces.join('\n').replace(/^\n|\n$/g, '')
      : pieces.map((line) => joinWrappedLines(line.replace(/[\t\f ]+/g, ' ')).trim()).join('\n').trim()
    if (text.trim()) blocks.push({ text, line: firstLine, heading, start, end })
    pieces = ['']
    start = end = undefined
    firstLine = undefined
  }
  const visit = (node: MarkupNode, line?: number) => {
    if (node.hidden || (node.tag && skip.has(node.tag))) return
    if (node.value !== undefined) {
      pieces[pieces.length - 1] += node.value
      if (node.value.trim()) {
        start ??= node.textNode
        end = node.textNode
        firstLine ??= line ?? node.line
      }
      return
    }
    if (node.tag === 'br') {
      pieces.push('')
      return
    }
    const isHeading = /^h[1-6]$/.test(node.tag ?? '')
    const split = isHeading || (node.tag !== undefined && boundary.has(node.tag))
    const previousHeading = heading
    const previousPreformatted = preformatted
    if (split) {
      flush()
      heading = isHeading
      preformatted = preformatted || node.tag === 'pre'
    }
    for (const child of node.children ?? []) visit(child, split ? node.line : line)
    if (split) {
      flush()
      heading = previousHeading
      preformatted = previousPreformatted
    }
  }
  visit(root)
  flush()
  return blocks
}

export function chapterBlocks(body: Element): MarkupBlock[] {
  return flatten(fromDom(body))
}

export function htmlBlocks(html: string): { blocks: MarkupBlock[]; title?: string; author?: string } {
  const doc = parse(html, { sourceCodeLocationInfo: true, scriptingEnabled: false })
  const root = doc.childNodes.find((node): node is Html.Element => tree.isElementNode(node) && node.tagName === 'html')
  const head = root?.childNodes.find((node): node is Html.Element => tree.isElementNode(node) && node.tagName === 'head')
  const body = root?.childNodes.find((node): node is Html.Element => tree.isElementNode(node) && node.tagName === 'body')
  const title = head?.childNodes.find((node): node is Html.Element => tree.isElementNode(node) && node.tagName === 'title')
    ?.childNodes.find(tree.isTextNode)?.value.trim()
  const author = head?.childNodes.find((node): node is Html.Element => tree.isElementNode(node)
    && node.tagName === 'meta' && node.attrs.some(({ name, value }) => name === 'name' && value.toLowerCase() === 'author'))
    ?.attrs.find(({ name }) => name === 'content')?.value.trim()
  return { title, author, blocks: body ? flatten(fromHtml(body)) : [] }
}

export function inspectHtml(bytes: Uint8Array, fallback: string): Inspection {
  const { blocks, title, author } = htmlBlocks(decodeText(bytes, true))
  return {
    title: title || blocks.find((block) => block.heading)?.text || fallback,
    author: author || '', format: 'html', issues: [],
    blocks: blocks.map(({ text, line, heading }) => ({ text, line, label: heading ? text : line ? `第 ${line} 行` : undefined })),
  }
}
