import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCanvas, loadImage } from '@napi-rs/canvas'

const studio = fileURLToPath(new URL('../../', import.meta.url))
const sources = join(studio, 'launcher')
const defaultOutput = join(studio, '.runtime', 'p7', 'launcher', '知墨.exe')
const sourceOutput = join(studio, 'build', 'launcher', '知墨.exe')

async function writeSealIcon(path) {
  const seal = await loadImage(join(studio, 'public', 'seal.svg'))
  const sizes = [16, 24, 32, 48, 64, 128, 256]
  const directory = Buffer.alloc(6 + 16 * sizes.length)
  directory.writeUInt16LE(1, 2)
  directory.writeUInt16LE(sizes.length, 4)
  const images = []
  let offset = directory.length

  for (const [index, size] of sizes.entries()) {
    const canvas = createCanvas(size, size)
    canvas.getContext('2d').drawImage(seal, 0, 0, size, size)
    const image = canvas.toBuffer('image/png')
    const entry = 6 + 16 * index
    directory[entry] = directory[entry + 1] = size % 256
    directory.writeUInt16LE(1, entry + 4)
    directory.writeUInt16LE(32, entry + 6)
    directory.writeUInt32LE(image.length, entry + 8)
    directory.writeUInt32LE(offset, entry + 12)
    images.push(image)
    offset += image.length
  }

  await writeFile(path, Buffer.concat([directory, ...images]))
}

export async function buildLauncher(outputPath = defaultOutput, {source = false} = {}) {
  if (process.platform !== 'win32') throw new Error('请在 Windows x64 上构建知墨启动器。')
  const csc = join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
  const output = resolve(outputPath)
  await mkdir(dirname(output), { recursive: true })
  const temp = await mkdtemp(join(dirname(output), '.zhimo-launcher-'))
  try {
    const icon = join(temp, 'seal.ico')
    const executable = join(temp, basename(output))
    await writeSealIcon(icon)
    const files = source ? [join('source', 'SourceLauncher.cs'), 'Windows.cs'] :
      (await readdir(sources)).filter(name => name.endsWith('.cs')).sort()
    const result = spawnSync(csc, [
      '/nologo', '/target:winexe', '/platform:x64', '/optimize+', '/codepage:65001',
      '/reference:System.Windows.Forms.dll', '/reference:System.Drawing.dll', '/reference:System.Web.Extensions.dll',
      `/win32icon:${icon}`, `/out:${executable}`, ...files.map(name => join(sources, name)),
    ], { cwd: studio, stdio: 'inherit', windowsHide: true })
    if (result.error) throw new Error('无法启动系统的 .NET Framework 64 位 C# 编译器。', { cause: result.error })
    if (result.status !== 0) throw new Error(`知墨启动器编译失败（${result.status}）。`)
    await rename(executable, output)
    return output
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const source = process.argv[2] === '--source'
  buildLauncher(source ? process.argv[3] ?? sourceOutput : process.argv[2], {source}).then(
    output => console.log(output),
    error => {
      console.error(error)
      process.exitCode = 1
    },
  )
}
