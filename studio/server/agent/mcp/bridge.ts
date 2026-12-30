import { createConnection } from 'node:net'

// Codex launches only this byte relay. The SDK, grants and business services
// stay in the Studio process which owns the live library and SQLite connection.
const channel = process.env.ZHIMO_MCP_CHANNEL
delete process.env.ZHIMO_MCP_CHANNEL
if (!channel) process.exit(1)
const [address, secret] = JSON.parse(channel) as [string, string]
const socket = createConnection(address)
socket.once('connect', () => {
  socket.write(Buffer.from(secret, 'hex'))
  process.stdin.pipe(socket).pipe(process.stdout)
})
socket.on('error', () => { process.exitCode = 1 })
process.stdout.on('error', () => socket.destroy())
process.stdin.on('error', () => socket.destroy())
socket.once('close', () => { process.stdin.destroy() })
