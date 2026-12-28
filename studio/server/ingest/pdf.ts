import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCanvas } from '@napi-rs/canvas'
import { AnnotationMode, OPS, getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs'
import type { PDFPageProxy } from 'pdfjs-dist/legacy/build/pdf.mjs'
import type { PDFOperatorList, TextItem } from 'pdfjs-dist/types/src/display/api.js'
import type { Inspection, SourceBlock } from '../../shared/commission.js'
import { inspectPdfStructure } from './pdf-structure.js'
import { isGarbled, joinWrappedLines } from './text.js'

const pdfRoot = fileURLToPath(new URL('./', import.meta.resolve('pdfjs-dist/package.json')))
const asset = (directory: string) => join(pdfRoot, directory).replaceAll('\\', '/') + '/'

function loadingTask(bytes: Uint8Array) {
  if (!Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 1024)).includes('%PDF-')) {
    throw new Error('文件内容不是有效的 PDF。')
  }
  return getDocument({
    data: bytes, stopAtErrors: true, enableXfa: false, useWorkerFetch: false, useSystemFonts: true,
    cMapUrl: asset('cmaps'), standardFontDataUrl: asset('standard_fonts'), wasmUrl: asset('wasm'),
    iccUrl: asset('iccs'), cMapPacked: true, maxImageSize: 48_000_000, canvasMaxAreaInBytes: 96 * 1024 * 1024,
  })
}

type PdfLine = { text: string; x: number; y: number; size: number; vertical: boolean }

function textLines(items: TextItem[]): PdfLine[] {
  const lines: PdfLine[] = []
  let line: PdfLine | undefined
  let previous: TextItem | undefined
  for (const item of items) {
    const [, , , , x, y] = item.transform as number[]
    const size = Math.hypot(item.transform[0], item.transform[1]) || item.height || 1
    const vertical = item.dir === 'ttb'
    if (line && item.str.trim()) {
      const shift = vertical ? Math.abs(x - line.x) : Math.abs(y - line.y)
      const superscript = previous && !vertical && size < line.size * 0.85
        && Math.abs(x - previous.transform[4] - previous.width) < line.size * 0.5
      if (vertical !== line.vertical || (shift > line.size * 0.64 && !superscript)) line = undefined
    }
    if (!line && item.str.trim()) {
      line = { text: '', x, y, size, vertical }
      lines.push(line)
    }
    if (line) line.text += item.str
    if (item.hasEOL) line = undefined
    previous = item
  }
  return lines.map((entry) => ({ ...entry, text: entry.text.trim() })).filter(({ text }) => text)
}

function pdfBlocks(lines: PdfLine[], page: number): SourceBlock[] {
  const blocks: SourceBlock[] = []
  let current: string[] = []
  const flush = () => {
    if (current.length) blocks.push({ text: joinWrappedLines(current.join('\n')), page, label: `第 ${page} 页` })
    current = []
  }
  let last: PdfLine | undefined
  for (const line of lines) {
    if (last) {
      const gap = line.vertical ? Math.abs(last.x - line.x) : last.y - line.y
      const sizeRatio = Math.max(line.size, last.size) / Math.min(line.size, last.size)
      const indented = !line.vertical && line.x - last.x > line.size * 1.2 && /[。！？.!?）]$/u.test(last.text)
      if (line.vertical !== last.vertical || gap < 0 || gap > Math.max(line.size, last.size) * 1.65 || sizeRatio > 1.27 || indented) flush()
    }
    current.push(line.text)
    last = line
  }
  flush()
  return blocks
}

type Matrix = [number, number, number, number, number, number]
const identity: Matrix = [1, 0, 0, 1, 0, 0]
const imageOperators = new Set<number>([
  OPS.paintImageXObject, OPS.paintInlineImageXObject, OPS.paintImageMaskXObject,
  OPS.paintImageXObjectRepeat, OPS.paintInlineImageXObjectGroup, OPS.paintImageMaskXObjectRepeat,
])

function multiply([a, b, c, d, e, f]: Matrix, [g, h, i, j, k, l]: Matrix): Matrix {
  return [a * g + c * h, b * g + d * h, a * i + c * j, b * i + d * j, a * k + c * l + e, b * k + d * l + f]
}

function imageCoverage(operators: PDFOperatorList, [left, bottom, right, top]: number[]): number {
  const stack: Matrix[] = []
  const grid = new Uint8Array(16 * 16)
  const mark = ([a, b, c, d, e, f]: Matrix) => {
    const xs = [e, a + e, c + e, a + c + e]
    const ys = [f, b + f, d + f, b + d + f]
    const x1 = Math.min(...xs), x2 = Math.max(...xs)
    const y1 = Math.min(...ys), y2 = Math.max(...ys)
    for (let row = 0; row < 16; row += 1) {
      const y = bottom + (row + 0.5) * (top - bottom) / 16
      if (y < y1 || y > y2) continue
      for (let column = 0; column < 16; column += 1) {
        const x = left + (column + 0.5) * (right - left) / 16
        if (x >= x1 && x <= x2) grid[row * 16 + column] = 1
      }
    }
  }
  let matrix = identity
  for (const [index, operation] of operators.fnArray.entries()) {
    const args = operators.argsArray[index]
    if (operation === OPS.save || operation === OPS.paintFormXObjectBegin) stack.push(matrix)
    if (operation === OPS.restore || operation === OPS.paintFormXObjectEnd) matrix = stack.pop() ?? identity
    if (operation === OPS.transform) matrix = multiply(matrix, args as Matrix)
    if (operation === OPS.paintFormXObjectBegin && args?.[0]) matrix = multiply(matrix, args[0] as Matrix)
    if (!imageOperators.has(operation)) continue
    if (operation === OPS.paintInlineImageXObjectGroup) {
      for (const part of args[1]) mark(multiply(matrix, part.transform))
    } else if (operation === OPS.paintImageXObjectRepeat || operation === OPS.paintImageMaskXObjectRepeat) {
      const [sx, skewX, skewY, sy, positions] = operation === OPS.paintImageXObjectRepeat
        ? [args[1], 0, 0, args[2], args[3]] : args.slice(1)
      for (let offset = 0; offset < positions.length; offset += 2) {
        mark(multiply(matrix, [sx, skewX, skewY, sy, positions[offset], positions[offset + 1]]))
      }
    } else {
      mark(matrix)
    }
  }
  return grid.reduce((total, value) => total + value, 0) / grid.length
}

async function drawPage(page: PDFPageProxy, maxDimension: number, maxScale: number) {
  const original = page.getViewport({ scale: 1 })
  const scale = Math.min(maxScale, maxDimension / Math.max(original.width, original.height))
  const viewport = page.getViewport({ scale })
  const canvas = createCanvas(Math.max(1, Math.ceil(viewport.width)), Math.max(1, Math.ceil(viewport.height)))
  const context = canvas.getContext('2d')
  await page.render({ canvas: null, canvasContext: context as unknown as CanvasRenderingContext2D,
    viewport, background: '#ffffff' }).promise
  return { canvas, context }
}

async function hasVisibleMarks(page: PDFPageProxy): Promise<boolean> {
  const { canvas, context } = await drawPage(page, 384, 2)
  const { data } = context.getImageData(0, 0, canvas.width, canvas.height)
  for (let index = 0; index < data.length; index += 4) {
    if (data[index] < 248 || data[index + 1] < 248 || data[index + 2] < 248) return true
  }
  return false
}

const folio = /^(?:(?:第\s*)?\d{1,5}(?:\s*页)?|[IVXLCDM]{1,8})$/i

function documentError(error: unknown): Error {
  if (error instanceof Error && error.name === 'PasswordException') return new Error('PDF 已加密，请提供可打开的版本。')
  return new Error('无法读取 PDF，请检查文件是否完整。', { cause: error })
}

export async function inspectPdf(bytes: Uint8Array, fallback: string): Promise<Inspection> {
  const hasEof = Buffer.from(bytes.buffer, bytes.byteOffset + Math.max(0, bytes.byteLength - 65536), Math.min(bytes.byteLength, 65536))
    .includes('%%EOF')
  const structure = await inspectPdfStructure(bytes)
  const task = loadingTask(bytes)
  // PDF.js reports page-tree recovery via a warning instead of a public result field.
  let damagedTree = false
  let lostPageData = false
  const warn = console.warn
  console.warn = (...args: unknown[]) => {
    if (typeof args[0] === 'string' && /checkLastPage - invalid \/Pages tree \/Count/.test(args[0])) damagedTree = true
    else {
      if (typeof args[0] === 'string' && /image exceeded maximum allowed size|unable to decode image|(?:getTextContent|getOperatorList) - ignoring/i.test(args[0])) {
        lostPageData = true
      }
      warn(...args)
    }
  }
  try {
    const doc = await task.promise.catch((error: unknown) => { throw documentError(error) })
    if (!Number.isSafeInteger(doc.numPages) || doc.numPages < 1) throw new Error('PDF 没有可读取的页面。')
    const metadata = await doc.getMetadata().catch(() => undefined)
    const info = metadata?.info as { Title?: unknown; Author?: unknown } | undefined
    const result: Inspection = {
      title: (typeof info?.Title === 'string' && info.Title.trim()) || fallback,
      author: (typeof info?.Author === 'string' && info.Author.trim()) || '',
      format: 'pdf', pages: doc.numPages, blocks: [], issues: [],
    }
    if (damagedTree || structure?.damagedTree || !hasEof) {
      const reason = damagedTree || structure?.damagedTree ? 'PDF 的页树包含异常引用或页数不一致' : 'PDF 缺少正常的文件结束标记'
      result.issues.push({ id: 'pdf:structure', kind: 'missing', message: `${reason}，文件可能不完整，请核对原稿。` })
    } else if (!structure) {
      result.issues.push({ id: 'pdf:structure', kind: 'quality', message: '无法完成 PDF 的页树检查，请核对原稿的页数与内容。' })
    }
    const labels = await doc.getPageLabels().catch(() => null)
    for (let number = 1; number <= doc.numPages; number += 1) {
      const id = `pdf:${number}`
      const where = `第 ${number} 页`
      const previousLabel = labels?.[number - 2]?.match(/^(.*?)(\d+)$/)
      const label = labels?.[number - 1]?.match(/^(.*?)(\d+)$/)
      if (previousLabel && label && previousLabel[1] === label[1] && Number(label[2]) - Number(previousLabel[2]) > 1) {
        result.issues.push({ id: `${id}:labels`, kind: 'missing', page: number,
          message: `第 ${number - 1}–${number} 页的 PDF 页标签从「${previousLabel[0]}」跳至「${label[0]}」，请核对是否缺页。` })
      }
      let page: PDFPageProxy | undefined
      try {
        lostPageData = false
        page = await doc.getPage(number)
        const { items } = await page.getTextContent({ disableNormalization: true })
        const lines = textLines(items.filter((item): item is TextItem => 'str' in item))
        result.blocks.push(...pdfBlocks(lines, number))
        if (page.ref && structure?.badContents.has(`${page.ref.num}:${page.ref.gen}`)) {
          result.issues.push({ id, kind: 'missing', page: number, message: `${where}引用的正文内容缺失或损坏，请重试或补充完整原稿。` })
          continue
        }
        const operators = await page.getOperatorList({ annotationMode: AnnotationMode.DISABLE })
        if (lostPageData) throw new Error('第 ' + number + ' 页内容不完整。')
        const text = lines.map((line) => line.text).join('\n')
        if (!text) {
          const visibleMarks = await hasVisibleMarks(page)
          if (lostPageData) throw new Error('第 ' + number + ' 页内容不完整。')
          if (visibleMarks) {
            result.issues.push({ id, kind: 'ocr', page: number, decision: 'ocr', message: `${where}有可见内容但没有文本层，建议识别本页。` })
          } else {
            result.issues.push({ id, kind: 'blank', page: number, decision: 'skip', message: `${where}为空白页，建议跳过。` })
          }
        } else if (/\(cid:\d+\)/i.test(text) || isGarbled(text)) {
          result.issues.push({ id, kind: 'quality', page: number, message: `${where}的文本层含有疑似乱码，请核对原页或重试识别。` })
        } else if (lines.length <= 2 && (lines.every((line) => folio.test(line.text)) || text.length <= 40)
          && imageCoverage(operators, page.view) >= 0.6) {
          result.issues.push({ id, kind: 'quality', page: number, message: `${where}大部分区域为图像，仅提取到少量文字，请核对原页是否需要识别。` })
        }
      } catch {
        result.issues.push({ id, kind: 'missing', page: number, message: `${where}读取失败，内容可能不完整，请重试或核对原稿。` })
      } finally {
        page?.cleanup()
      }
    }
    return result
  } finally {
    console.warn = warn
    await task.destroy()
  }
}

export async function renderPdf(bytes: Uint8Array, number: number): Promise<Uint8Array> {
  const task = loadingTask(bytes)
  try {
    const doc = await task.promise.catch((error: unknown) => { throw documentError(error) })
    if (number > doc.numPages) throw new Error(`页码超出 PDF 范围（共 ${doc.numPages} 页）。`)
    try {
      const page = await doc.getPage(number)
      const { canvas } = await drawPage(page, 2200, 2.5)
      return new Uint8Array(canvas.toBuffer('image/png'))
    } catch (error) {
      throw new Error(`无法渲染 PDF 第 ${number} 页，请重试或检查原稿。`, { cause: error })
    }
  } finally {
    await task.destroy()
  }
}
