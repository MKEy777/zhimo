import { open } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import { parentPort, workerData } from 'node:worker_threads'
import { manuscriptLimitMiB } from '../../shared/commission.js'
import type { Inspection } from '../../shared/commission.js'
import type { IngestJob } from './index.js'
import { checkPage, isGarbled, plainBlocks } from './text.js'

const formats = new Map([
  ['.pdf', 'pdf'], ['.epub', 'epub'], ['.html', 'html'], ['.htm', 'html'],
  ['.md', 'md'], ['.markdown', 'md'], ['.txt', 'txt'],
] as const)
type Extension = Parameters<typeof formats.get>[0]
const mib = 1024 * 1024

async function readManuscript(path: string, limit: number): Promise<Buffer> {
  const fd = await open(path, 'r').catch((error: unknown) => {
    throw new Error('无法打开本地书稿，请检查文件是否仍在。', { cause: error })
  })
  try {
    const { size, isFile } = await fd.stat().then((stats) => ({ size: stats.size, isFile: stats.isFile() }))
    if (!isFile || size < 1) throw new Error('书稿文件为空或无法读取。')
    if (size > limit) throw new Error(`书稿文件超过 ${limit / mib} MiB，请拆分后导入。`)
    const bytes = Buffer.allocUnsafe(size)
    let offset = 0
    while (offset < size) {
      const { bytesRead } = await fd.read(bytes, offset, size - offset, offset)
      if (!bytesRead) throw new Error('读取期间书稿发生变化，请重试。')
      offset += bytesRead
    }
    if ((await fd.read(Buffer.alloc(1), 0, 1, size)).bytesRead) throw new Error('读取期间书稿发生变化，请重试。')
    return bytes
  } catch (error) {
    if (error instanceof Error && /^[\p{Script=Han}]/u.test(error.message)) throw error
    throw new Error('无法读取本地书稿，请重试。', { cause: error })
  } finally {
    await fd.close()
  }
}

function byteView(bytes: Buffer): Uint8Array {
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

async function inspect(path: string, name: string): Promise<Inspection> {
  const filename = basename(name.replace(/\\/g, '/'))
  const extension = extname(filename)
  const format = formats.get(extension.toLowerCase() as Extension)
  if (!format) throw new Error('暂不支持此书稿格式。请选择 PDF、EPUB、HTML、Markdown 或 TXT 文件。')
  const title = basename(filename, extension).trim() || '未命名书稿'
  const bytes = await readManuscript(path, manuscriptLimitMiB(format) * mib)
  if (format === 'pdf') return (await import('./pdf.js')).inspectPdf(byteView(bytes), title)
  if (format === 'epub') return (await import('./epub.js')).inspectEpub(bytes, title)

  if (bytes.subarray(0, 5).equals(Buffer.from('%PDF-')) || bytes.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) {
    throw new Error('书稿内容与原文件格式不符，请检查文件扩展名。')
  }
  let result: Inspection
  if (format === 'html') {
    result = (await import('./markup.js')).inspectHtml(bytes, title)
  } else if (format === 'md') {
    result = (await import('./markdown.js')).inspectMarkdown(bytes, title)
  } else {
    const { decodeText } = await import('./decode.js')
    result = { title, author: '', format, blocks: plainBlocks(decodeText(bytes)), issues: [] }
  }
  if (!result.blocks.length) throw new Error('书稿中没有可读取的正文。请检查文件内容或补充文字版本。')
  if (result.blocks.some(({ text }) => isGarbled(text))) {
    result.issues.push({ id: `${format}:text`, kind: 'quality', message: '书稿含有疑似乱码，请核对原稿或换用 UTF-8 编码版本。' })
  }
  return result
}

const job: IngestJob = workerData
if (!parentPort) throw new Error('书稿导入必须在 Node worker 中运行。')
try {
  if (job.operation === 'inspect') {
    parentPort.postMessage({ result: await inspect(job.path, job.name) })
  } else if (job.operation === 'illustration') {
    const bytes = await readManuscript(job.path, manuscriptLimitMiB('epub') * mib)
    const result = await (await import('./epub.js')).epubIllustration(bytes, job.section, job.image)
    parentPort.postMessage({ result })
  } else {
    checkPage(job.page)
    const bytes = await readManuscript(job.path, manuscriptLimitMiB('pdf') * mib)
    const result = await (await import('./pdf.js')).renderPdf(byteView(bytes), job.page)
    parentPort.postMessage({ result }, [result.buffer as ArrayBuffer])
  }
} catch (error) {
  const message = error instanceof Error && /^[\p{Script=Han}]|^(?:PDF|EPUB|Markdown)\b/u.test(error.message)
    ? error.message : '书稿处理失败，请检查文件内容后重试。'
  parentPort.postMessage({ error: message })
}
