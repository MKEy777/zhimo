import type { SourceBlock } from '../../shared/commission.js'

export function checkPage(page: number): void {
  if (!Number.isSafeInteger(page) || page < 1) throw new Error('页码必须是从 1 开始的整数。')
}

const eastAsian = '[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}\\u3000-\\u303f\\uff01-\\uff60]'
const eastAsianLineBreak = new RegExp(`(?<=${eastAsian})[ \\t]*\\n[ \\t]*(?=${eastAsian})`, 'gu')

/** Join a visual wrap inside a paragraph without changing explicit spaces or glyphs. */
export function joinWrappedLines(text: string): string {
  return text.replace(eastAsianLineBreak, '').replace(/[ \t]*\n[ \t]*/g, ' ')
}

export function isGarbled(text: string): boolean {
  const bad = text.match(/[\ufffd\p{Co}\u0000-\u0008\u000b\u000e-\u001f\u007f-\u009f]/gu)?.length ?? 0
  const visible = text.match(/\S/gu)?.length ?? 0
  return bad > 0 && (bad >= Math.max(1, visible * 0.08))
}

export function plainBlocks(text: string): SourceBlock[] {
  const blocks: SourceBlock[] = []
  let paragraph: string[] = []
  let start = 1
  const flush = () => {
    if (paragraph.length) {
      blocks.push({ text: paragraph.join('\n'), label: `第 ${start} 行`, line: start })
      paragraph = []
    }
  }
  for (const [index, raw] of text.split(/\r\n?|\n/).entries()) {
    const line = raw.trim()
    if (!line) {
      flush()
    } else if (/^(?:第[〇零一二三四五六七八九十百千\d]+[章回卷篇部节]\s*.*|[【〔].{1,50}[】〕])$/u.test(line)) {
      flush()
      blocks.push({ text: line, label: line, line: index + 1 })
    } else {
      if (!paragraph.length) start = index + 1
      paragraph.push(raw)
    }
  }
  flush()
  return blocks
}

export function readOcrBlocks(text: string, page: number): SourceBlock[] {
  checkPage(page)
  if (typeof text !== 'string') throw new Error(`第 ${page} 页未返回可用的 OCR 文本。`)
  const body = text.trim().replace(/^```(?:text|plaintext|markdown|md)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i, '$1').trim()
  const noText = /^(?:[（(\[【]\s*)?(?:空白(?:页)?|无(?:可(?:识别|辨认)的?)?(?:文本|文字)|未(?:识别|检测)到(?:任何)?(?:文本|文字)|无法(?:识别|辨认)|图(?:片|像)不清晰|blank page|no (?:readable )?(?:text|content)(?: detected| found)?|illegible|n\/a|null|none)[。.!！\])）】\s]*$/iu
  const errorEnvelope = /^(?:\{\s*"(?:error|message|status|choices|text|content|code)"\s*:|<!doctype\s+html|<html\b|<\?xml\b|(?:ocr\s+)?(?:error|failed|failure|exception)[\s:：]|(?:OCR\s*)?(?:处理|识别|请求)失败[。:：\s]|(?:http\s+)?(?:429|5\d\d)\s+(?:too many requests|internal server error|service unavailable|bad gateway|gateway timeout)|request timed out)/iu
  const refusal = /^(?:(?:抱歉[，,。\s]*)?(?:(?:我|本模型)无法|无法(?:识别|读取|辨认|转录|处理))|(?:sorry[,.!\s]+)?(?:i\s+(?:cannot|can['’]t|am unable to)|unable to)\s+(?:read|see|view|access|process|transcribe|extract|identify|perform))/iu
  if (!body || body.length > 1_000_000 || noText.test(body) || errorEnvelope.test(body) || refusal.test(body)
    || isGarbled(body) || /^[\p{P}\s]+$/u.test(body)) {
    throw new Error(`第 ${page} 页未返回可用的 OCR 文本，请重试。`)
  }
  return plainBlocks(body).map(({ text: paragraph }) => ({
    text: joinWrappedLines(paragraph), page, label: `第 ${page} 页（OCR）`, ocr: true,
  }))
}
