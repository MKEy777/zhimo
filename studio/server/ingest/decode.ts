import chardet from 'chardet'
import { isGarbled } from './text.js'

const encodingError = '无法读取书稿的文字编码，请保存为 UTF-8 或检查文件是否损坏。'

function decode(bytes: Uint8Array, encoding: string): string | undefined {
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes)
  } catch {
    return undefined
  }
}

function utf16Signature(bytes: Uint8Array): string | undefined {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le'
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be'
  const size = Math.min(bytes.length, 4096) & ~1
  if (size < 8) return
  let evenZero = 0
  let oddZero = 0
  for (let index = 0; index < size; index += 2) {
    if (!bytes[index]) evenZero += 1
    if (!bytes[index + 1]) oddZero += 1
  }
  if (evenZero >= size / 5 && oddZero === 0) return 'utf-16be'
  if (oddZero >= size / 5 && evenZero === 0) return 'utf-16le'
}

function declaredEncoding(bytes: Uint8Array): string | undefined {
  const header = Buffer.from(bytes.subarray(0, 4096)).toString('latin1').replace(/<!--[\s\S]*?-->/g, '')
  const declaration = header.match(/^\s*<\?xml[^>]*\bencoding\s*=\s*["']([^"']+)["']/i)?.[1]
  if (declaration) return declaration
  for (const tag of header.matchAll(/<meta\b[^>]*>/gi)) {
    const encoding = tag[0].match(/\bcharset\s*=\s*["']?([\w-]+)/i)?.[1]
    if (encoding) return encoding
  }
}

export function decodeText(bytes: Uint8Array, markup = false): string {
  const utf16 = utf16Signature(bytes)
  const utf8Bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
  const specified = utf16 ?? (utf8Bom ? 'utf-8' : markup ? declaredEncoding(bytes) : undefined)
  if (specified) {
    const text = decode(bytes, specified)
    if (text === undefined || text.includes('\0')) throw new Error(encodingError)
    return text
  }
  if (bytes.includes(0)) throw new Error('书稿包含无法读取的二进制内容。')

  const utf8 = decode(bytes, 'utf-8')
  if (utf8 !== undefined) return utf8

  const matches = chardet.analyse(bytes.subarray(0, 64 * 1024))
  const candidates = ['gb18030', 'big5'].map((encoding) => ({
    text: decode(bytes, encoding),
    confidence: matches.find(({ name }) => name.toLowerCase() === encoding)?.confidence ?? 0,
  })).sort((a, b) => b.confidence - a.confidence)
  const text = candidates.find((candidate) => candidate.text && !isGarbled(candidate.text))?.text
  if (text === undefined) throw new Error(encodingError)
  return text
}
