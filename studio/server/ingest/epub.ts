import { EPUB } from 'foliate-js/epub.js'
import { fromRange, joinIndir } from 'foliate-js/epubcfi.js'
import { JSDOM, VirtualConsole } from 'jsdom'
import type { Inspection } from '../../shared/commission.js'
import { decodeText } from './decode.js'
import { chapterBlocks } from './markup.js'
import { isGarbled } from './text.js'
import { listZip, openZip, readZipEntry } from './zip.js'

function localized(value?: string | Record<string, unknown>): string {
  if (typeof value === 'string') return value.trim()
  return Object.values(value ?? {}).find((item): item is string => typeof item === 'string')?.trim() ?? ''
}

function archivePath(href: string): string | undefined {
  const path = href.split('#')[0]
  if (path.split('/').some((part) => !part || part === '.' || part === '..' || /[:\\\u0000-\u001f\u007f]/.test(part))) return
  return path
}

interface LocalBook {
  book: EPUB
  exists(href: string): boolean
  unavailable(href: string): boolean
  read(href: string): Promise<Buffer>
}

async function withEpub<T>(bytes: Buffer, use: (opened: LocalBook) => Promise<T>): Promise<T> {
  const zip = await openZip(bytes)
  const window = new JSDOM(undefined, { virtualConsole: new VirtualConsole() }).window
  // Foliate calls the browser DOMParser. This window belongs to this ingest worker only.
  globalThis.DOMParser = window.DOMParser
  let book: EPUB | undefined
  try {
    const entries = await listZip(zip)
    const findEntry = (href: string) => {
      const path = archivePath(href)
      if (!path) return undefined
      if (entries.has(path)) return entries.get(path)
      try {
        const decoded = archivePath(decodeURIComponent(path))
        return decoded ? entries.get(decoded) : undefined
      } catch {
        return undefined
      }
    }
    const loadText = async (href: string) => {
      const entry = findEntry(href)
      if (!entry) return null
      const text = decodeText(await readZipEntry(zip, entry), true)
      if (/<!ENTITY\b|<!DOCTYPE\s+[^>]*\[/i.test(text)) throw new Error('EPUB 包含不受支持的 XML 实体声明。')
      return text
    }
    const encrypted = new Set<string>()
    const encryption = await loadText('META-INF/encryption.xml')
    if (encryption) {
      const doc = new window.DOMParser().parseFromString(encryption, 'application/xml')
      for (const ref of doc.getElementsByTagNameNS('http://www.w3.org/2001/04/xmlenc#', 'CipherReference')) {
        const href = ref.getAttribute('URI')
        if (href) {
          const entry = findEntry(href)
          if (entry) encrypted.add(entry.fileName)
        }
      }
    }

    book = new EPUB({
      loadText,
      loadBlob: async () => null,
      getSize: (href) => findEntry(href)?.uncompressedSize ?? 0,
    })
    try {
      await book.init()
    } catch (error) {
      throw new Error('无法读取 EPUB 的目录或元数据，请检查书稿是否完整。', { cause: error })
    }
    const unavailable = (href: string) => {
      const entry = findEntry(href)
      return !entry || encrypted.has(entry.fileName) || entry.isEncrypted()
    }
    return await use({ book, unavailable, exists: href => Boolean(findEntry(href)), async read(href) {
      const entry = findEntry(href)
      if (!entry || unavailable(href)) throw new Error('插图资源不可用。')
      return readZipEntry(zip, entry)
    } })
  } finally {
    book?.destroy()
    window.close()
    zip.close()
  }
}

export function epubIllustration(bytes: Buffer, sectionId: string, image: number) {
  return withEpub(bytes, async ({ book, read, unavailable }) => {
    const section = book.sections.find(item => item.id === sectionId)
    if (!section || unavailable(section.id)) throw new Error('找不到该插图所在的原书章节。')
    const doc = await section.createDocument()
    const paths: string[] = []
    for (const node of doc.querySelectorAll('img, image')) {
      const href = node.getAttribute('src') || node.getAttribute('href') ||
        node.getAttributeNS('http://www.w3.org/1999/xlink', 'href')
      if (!href || /^([a-z][\w+.-]*:|\/)/i.test(href.trim())) continue
      const path = section.resolveHref(href)
      if (!unavailable(path)) paths.push(path)
    }
    if (!paths[image]) throw new Error('本章没有对应的本地插图。')
    const data = await read(paths[image])
    // Never serve an arbitrary ZIP member or active document as a browser resource.
    const signature = data.subarray(0, 12).toString('hex')
    if (signature.startsWith('89504e470d0a1a0a')) return { type: 'image/png', data }
    if (signature.startsWith('ffd8ff')) return { type: 'image/jpeg', data }
    if (/^47494638(37|39)61/.test(signature)) return { type: 'image/gif', data }
    if (/^52494646.{8}57454250/.test(signature)) return { type: 'image/webp', data }
    throw new Error('此插图格式暂不支持。')
  })
}

export async function inspectEpub(bytes: Buffer, fallback: string): Promise<Inspection> {
  return withEpub(bytes, async ({ book, unavailable, exists }) => {
    const { resources, metadata } = book
    const authors = Array.isArray(metadata.author) ? metadata.author : metadata.author === undefined ? [] : [metadata.author]
    const inspection: Inspection = {
      title: localized(metadata.title) || fallback,
      author: authors.map((author) => localized(typeof author === 'object' && 'name' in author ? author.name : author)).filter(Boolean).join('、'),
      format: 'epub', blocks: [], issues: [],
    }
    const sections = new Map(book.sections.map((section) => [section.cfi, section]))
    for (const [index, item] of resources.spine.entries()) {
      const number = index + 1
      const section = sections.get(resources.cfis[index])
      const location = section ? `第 ${number} 个章节文件（${section.id}）` : `第 ${number} 个章节文件（${item.idref}）`
      const id = `epub:${number}`
      const missing = (reason: string) => inspection.issues.push({ id, kind: 'missing', message: `${location}${reason}` })
      if (!section || !exists(section.id)) {
        missing('不可用，请补充完整的 EPUB 或跳过该项。')
        continue
      }
      if (unavailable(section.id)) {
        missing('已加密，请补充可读取的版本。')
        continue
      }
      const mediaType = resources.getItemByID(item.idref)?.mediaType
      if (mediaType !== 'application/xhtml+xml' && mediaType !== 'text/html' && mediaType !== 'image/svg+xml') {
        inspection.issues.push({ id, kind: 'quality', message: `${location}没有可解析的文本格式，请补充文字版或跳过该项。` })
        continue
      }
      try {
        const doc = await section.createDocument()
        if (doc.querySelector('parsererror')) throw new Error('XML 格式错误')
        const body = doc.body ?? doc.getElementsByTagNameNS('http://www.w3.org/1999/xhtml', 'body')[0]
          ?? doc.getElementsByTagName('body')[0] ?? doc.documentElement
        const blocks = chapterBlocks(body)
        if (!blocks.length) {
          if (body.querySelector('img, image, svg, object, canvas, picture') || mediaType === 'image/svg+xml') {
            inspection.issues.push({ id, kind: 'quality', message: `${location}有图像且没有可提取文字，请补充文字版或跳过该项。` })
          } else {
            inspection.issues.push({ id, kind: 'blank', decision: 'skip', message: `${location}没有可读内容，建议跳过。` })
          }
          continue
        }
        let label = `章节 ${number}`
        const chapter = blocks.map(({ text, heading, start, end }) => {
          if (heading) label = text
          let cfi = section.cfi
          if (start && end) {
            const range = doc.createRange()
            const startOffset = start.data.length - start.data.trimStart().length
            const endOffset = end.data.trimEnd().length
            range.setStart(start, startOffset)
            range.setEnd(end, endOffset)
            cfi = joinIndir(section.cfi, fromRange(range))
          }
          return { text, label, cfi, href: section.id }
        })
        inspection.blocks.push(...chapter)
        if (chapter.some(({ text }) => isGarbled(text))) {
          inspection.issues.push({ id, kind: 'quality', message: `${location}含有疑似乱码，请核对原稿或补充文字版。` })
        }
      } catch (error) {
        const reason = error instanceof Error && error.message.startsWith('EPUB') ? error.message : '无法解析正文。'
        missing(`读取失败。${reason}请重试或补充该章节。`)
      }
    }
    if (!resources.spine.length) throw new Error('EPUB 的阅读顺序中没有章节。')
    return inspection
  })
}
