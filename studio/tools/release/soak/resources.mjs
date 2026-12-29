import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { sampleIntervalMs } from './metrics.mjs'

const execute = promisify(execFile)

function powershell(appPid, browserPid, development) {
  return `
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'
    $all = Get-CimInstance -Query 'SELECT Name, ProcessId, ParentProcessId FROM Win32_Process'
    function Tree($root) {
      if (-not ($all | Where-Object ProcessId -eq $root)) { return }
      $ids = [Collections.Generic.List[int]]::new()
      $ids.Add($root)
      for ($i = 0; $i -lt $ids.Count; $i++) {
        foreach ($child in $all | Where-Object ParentProcessId -eq $ids[$i]) {
          if (-not $ids.Contains($child.ProcessId)) { $ids.Add($child.ProcessId) }
        }
      }
      return $ids.ToArray()
    }
    function Measure-Tree($ids) {
      if (-not $ids) { return $null }
      $processes = @(Get-Process -Id $ids -ErrorAction SilentlyContinue)
      if (-not $processes.Count) { return $null }
      return @{
        processCount = $processes.Count
        workingSetBytes = [int64](($processes | Measure-Object WorkingSet64 -Sum).Sum)
        privateBytes = [int64](($processes | Measure-Object PrivateMemorySize64 -Sum).Sum)
        cpuSeconds = [double](($processes | Measure-Object CPU -Sum).Sum)
      }
    }
    $app = @(Tree ${appPid})
    $browser = @(Tree ${browserPid})
    $node = ${development ? '@($app)' : `@($app | Where-Object { $_ -ne ${appPid} } | Where-Object {
      $id = $_; $all | Where-Object { $_.ProcessId -eq $id -and $_.Name -eq 'node.exe' }
    })`}
    $nodeStats = Measure-Tree $node
    $browserStats = Measure-Tree $browser
    $tcp = @(& netstat.exe -ano | ForEach-Object {
      $parts = $_.Trim() -split '\s+'
      if ($parts.Length -eq 5 -and $parts[0] -eq 'TCP' -and $parts[4] -match '^\d+$') {
        $id = [int]$parts[4]
        if ($app -contains $id -or $browser -contains $id) {
          @{ remote = $parts[2]; role = $(if ($browser -contains $id) { 'browser' } else { 'app' }) }
        }
      }
    })
    if ($LASTEXITCODE -ne 0) { throw 'netstat failed' }
    @{ node = $nodeStats; browser = $browserStats; tcp = $tcp } | ConvertTo-Json -Depth 4 -Compress
  `
}

export function externalTcp(remote) {
  const endpoint = remote.toLowerCase()
  return !!endpoint && !/^(?:127\.\d+\.\d+\.\d+:|0\.0\.0\.0:0$|\[::\]:0$|\[::1\]:|\[::ffff:127\.)/.test(endpoint)
}

export async function sampleResources(app, browserPid, elapsed, scheduledMs) {
  if (![app.pid, browserPid].every(pid => Number.isInteger(pid) && pid > 0)) throw Error('资源采样需要两个实际进程 PID。')
  const elapsedMs = elapsed()
  const command = Buffer.from(powershell(app.pid, browserPid, app.development), 'utf16le').toString('base64')
  const { stdout } = await execute(join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', command], { windowsHide: true, timeout: 12000 })
  const { node, browser, tcp } = JSON.parse(stdout)
  return { elapsedMs, scheduledMs, sampleMs: elapsed() - elapsedMs, time: new Date().toISOString(),
    node, browser, externalTcp: tcp.filter(socket => externalTcp(socket.remote)) }
}

export async function sampleTimeline(totalMs, elapsed, signal, capture) {
  for (let scheduledMs = 0; scheduledMs <= totalMs; scheduledMs += sampleIntervalMs) {
    if (scheduledMs > elapsed()) await delay(scheduledMs - elapsed(), undefined, { signal })
    signal.throwIfAborted()
    await capture(scheduledMs)
  }
}

export function memoryCurve(samples, totalMs) {
  const roles = [['node', 'Node', '#265d97'], ['browser', 'Chromium', '#aa4a27']]
  const left = 70, right = 870, top = 54, bottom = 285
  const mb = bytes => bytes / 2 ** 20
  const values = samples.flatMap(row => roles.map(([role]) => mb(row[role]?.workingSetBytes ?? 0)))
  const yMax = Math.max(100, Math.ceil(Math.max(...values) / 100) * 100)
  const xMax = Math.max(totalMs, ...samples.map(row => row.elapsedMs))
  const x = ms => left + (right - left) * ms / xMax
  const y = value => bottom - (bottom - top) * value / yMax
  const number = value => Number(value.toFixed(2))
  const ticks = Array.from({ length: 6 }, (_, i) => {
    const time = i / 5 * xMax
    const height = i / 5 * yMax
    return `<path d="M${left} ${y(height)}H${right}" stroke="#dee4eb"/><text x="${left - 10}" y="${y(height) + 4}" text-anchor="end">${number(height)}</text>` +
      `<text x="${x(time)}" y="${bottom + 20}" text-anchor="middle">${number(time / 60000)}</text>`
  }).join('\n')
  const series = roles.map(([role, label, color], i) => {
    let connected = false
    let previous
    const markers = []
    const points = samples.map(row => {
      const sample = row[role]
      if (!sample) { connected = false; return '' }
      const px = number(x(row.elapsedMs))
      const py = number(y(mb(sample.workingSetBytes)))
      const command = `${connected && row.scheduledMs - previous === sampleIntervalMs ? 'L' : 'M'}${px},${py}`
      connected = true
      previous = row.scheduledMs
      markers.push(`<circle cx="${px}" cy="${py}" r="2" fill="${color}"/>`)
      return command
    }).join(' ')
    return `<path d="${points}" fill="none" stroke="${color}" stroke-width="2"/>${markers.join('')}` +
      `<text x="${right - 140 + 85 * i}" y="32" fill="${color}">${label}</text>`
  }).join('\n')
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 920 345" role="img" aria-label="Node 与 Chromium 的工作集曲线">
    <rect width="920" height="345" fill="white"/>
    <g font-family="Microsoft YaHei, sans-serif" font-size="13" fill="#25364a">
      <text x="70" y="32" font-size="18">进程工作集（MiB）</text>
      ${ticks}
      ${series}
      <text x="470" y="332" text-anchor="middle">实际经过时间（分钟）</text>
    </g>
  </svg>\n`
}
