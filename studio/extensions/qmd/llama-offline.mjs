import { isAbsolute } from 'node:path'
import { getLlama as loadLlama, resolveModelFile as resolveFile } from 'node-llama-cpp'
export { LlamaLogLevel } from 'node-llama-cpp'

export function getLlama(options) {
  return loadLlama({ ...options, build: 'never', gpu: false, skipDownload: true })
}

export function resolveModelFile(file, options) {
  if (!isAbsolute(file) || file.startsWith('\\\\') || file.startsWith('//')) {
    throw new Error('QMD requires an absolute local model path')
  }
  return resolveFile(file, { ...options, download: false })
}
