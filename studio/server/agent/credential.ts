import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { AgentProblem } from './problem.js'

// DPAPI CurrentUser. The credential travels only through private pipes, and
// failures are never printed or passed through to the browser.
export async function protectCredential(key: string, endpoint: string) {
  const input = Buffer.from(key, 'ascii')
  try {
    return await dpapi('Protect', input, endpoint)
  } finally {
    input.fill(0)
  }
}

export async function unprotectCredential(blob: Uint8Array, endpoint: string, signal: AbortSignal) {
  const output = await dpapi('Unprotect', blob, endpoint, signal)
  try {
    const key = output.toString('ascii')
    if (!/^[!-~]{1,2048}$/.test(key)) throw credentialProblem()
    return key
  } finally {
    output.fill(0)
  }
}

function credentialProblem() {
  return new AgentProblem(503, '无法访问 Windows 凭据。请使用当前 Windows 用户重新保存 API 密钥。')
}

async function dpapi(operation: 'Protect' | 'Unprotect', input: Uint8Array, endpoint: string, signal?: AbortSignal) {
  if (process.platform !== 'win32' || !process.env.SystemRoot) throw credentialProblem()
  const root = process.env.SystemRoot
  const shell = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  // Bind each encrypted blob to the normalized endpoint, including its path.
  const entropy = createHash('sha256').update(`zhimo-studio:agent:${endpoint}`).digest('base64')
  const command = `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Security
    $memory = New-Object System.IO.MemoryStream
    [Console]::OpenStandardInput().CopyTo($memory)
    $inputBytes = $memory.ToArray()
    $entropy = [Convert]::FromBase64String('${entropy}')
    $result = [Security.Cryptography.ProtectedData]::${operation}(
      $inputBytes, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)
    [Console]::OpenStandardOutput().Write($result, 0, $result.Length)
  `
  const encoded = Buffer.from(command, 'utf16le').toString('base64')
  return new Promise<Buffer>((resolve, reject) => {
    const child = spawn(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000),
    })
    const chunks: Buffer[] = []
    let length = 0
    child.stdout.on('data', (chunk: Buffer) => {
      chunks.push(chunk)
      length += chunk.length
      if (length > 8192) child.kill()
    })
    child.stdin.on('error', () => reject(credentialProblem()))
    child.once('error', () => reject(credentialProblem()))
    child.once('close', code => {
      const output = code === 0 && length > 0 && length <= 8192 ? Buffer.concat(chunks, length) : undefined
      for (const chunk of chunks) chunk.fill(0)
      if (output) resolve(output)
      else reject(credentialProblem())
    })
    child.stdin.end(input)
  })
}
