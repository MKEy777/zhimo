param([switch]$NoBrowser, [switch]$StopServer, [switch]$Rollback)

$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
$port = if ($env:ZHIMO_PORT) { [int]$env:ZHIMO_PORT } else { 18769 }
$base = "http://127.0.0.1:$port"
$defaultDir = Join-Path $PSScriptRoot '.local'
$statePath = Join-Path $defaultDir '.zhimo-library-state.json'
$launchDir = if ($env:ZHIMO_DATA_DIR) { $env:ZHIMO_DATA_DIR } else { $defaultDir }
$instancePath = Join-Path $launchDir ".zhimo-server-$port.id"

function Get-StudioHealth {
    try {
        $health = Invoke-RestMethod -Uri "$base/api/health" -TimeoutSec 2
        if ($health.app -eq 'zhimo-studio') { return $health }
    } catch { return $null }
}

function Test-StudioVersion($Health) {
    return $Health -and $Health.appVersion -eq $version -and $Health.shelfCodex -eq $true
}

function Test-StudioOwner($Health) {
    return $Health.instanceId -and (Get-Content -LiteralPath $instancePath -Raw -ErrorAction SilentlyContinue) -eq $Health.instanceId
}

function Stop-StudioServer([string]$UpdateInstanceId) {
    $health = Get-StudioHealth
    if (-not $health) { return }
    $headers = @{ 'X-Zhimo' = 'studio' }
    $body = '{}'
    if ($UpdateInstanceId) {
        if ($health.instanceId -ne $UpdateInstanceId) { throw '知墨后台已切换，请重新启动。' }
        if ($health.busy -ne $false) { throw '知墨后台仍有任务在运行。请等待任务完成或暂停后再启动新版。' }
        $headers['X-Zhimo-Instance'] = $UpdateInstanceId
        $body = '{"onlyIfIdle":true}'
    }
    $null = Invoke-RestMethod -Method Post -Uri "$base/api/quit" -Headers $headers -ContentType 'application/json' -Body $body -TimeoutSec 5
    $limit = (Get-Date).AddSeconds(10)
    while (Get-StudioHealth) {
        if ((Get-Date) -gt $limit) { throw 'Shutdown timed out.' }
        Start-Sleep -Milliseconds 200
    }
    if (Test-StudioOwner $health) { Remove-Item -LiteralPath $instancePath -ErrorAction SilentlyContinue }
}

function Read-SwitchState {
    if ($env:ZHIMO_DATA_DIR -or -not (Test-Path -LiteralPath $statePath)) { return $null }
    try {
        return Get-Content -LiteralPath $statePath -Raw -Encoding UTF8 | ConvertFrom-Json
    } catch { return $null }
}

function Get-ActiveDataDir {
    if ($env:ZHIMO_DATA_DIR) { return $env:ZHIMO_DATA_DIR }
    $state = Read-SwitchState
    if ($state -and $state.activeDir) {
        $source = [string]$state.activeDir
        $libraryId = $null
        if ($state.version -eq 2 -and $state.originalDir -eq '.' -and $source -cmatch '^restored-libraries/([a-zA-Z0-9][a-zA-Z0-9_-]{0,95})$') {
            $libraryId = $Matches[1]
        } elseif ($state.version -eq 1 -and $state.originalDir -and [System.IO.Path]::IsPathRooted($source)) {
            $formerRestored = [System.IO.Path]::GetFullPath((Join-Path $state.originalDir 'restored-libraries')) + '\'
            if ($source.StartsWith($formerRestored, [System.StringComparison]::OrdinalIgnoreCase)) {
                $suffix = $source.Substring($formerRestored.Length)
                if ($suffix -cmatch '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$') { $libraryId = $suffix }
            }
        }
        if ($libraryId -and $libraryId -notmatch '^(con|prn|aux|nul|com[1-9]|lpt[1-9])$') {
            $restoredDir = Join-Path $defaultDir 'restored-libraries'
            $candidate = Join-Path $restoredDir $libraryId
            $dbFile = Join-Path $candidate 'studio.sqlite3'
            if (Test-Path -LiteralPath $dbFile -PathType Leaf) {
                $linked = Get-Item -LiteralPath $restoredDir, $candidate, $dbFile -Force |
                    Where-Object { $_.Attributes -band [System.IO.FileAttributes]::ReparsePoint }
                if (-not $linked) { return $candidate }
            }
        }
    }
    return $defaultDir
}

function Invoke-NativeRollback([string]$Reason) {
    if ($env:ZHIMO_DATA_DIR) {
        throw 'ZHIMO_DATA_DIR is set; rollback does not modify the default user library.'
    }
    $node = (Get-Command node.exe).Source
    $cli = Join-Path $PSScriptRoot 'build/server/backup/cli.js'
    if (Test-Path -LiteralPath $cli) {
        $argsList = @($cli, 'rollback', '--default-dir', $defaultDir, '--original')
        if ($Reason) { $argsList += @('--reason', $Reason) }
        $null = & $node @argsList
        if ($LASTEXITCODE -ne 0) { throw 'Library rollback failed.' }
        return
    }
    if (Test-Path -LiteralPath $statePath) {
        $state = Read-SwitchState
        if ($state.version -gt 2) { throw 'The library state requires a newer version of Zhimo.' }
        $tmp = Join-Path $defaultDir (".tmp-rollback-{0}.json" -f [Guid]::NewGuid().ToString('N'))
        $payload = @{
            version = 2
            activeDir = '.'
            previousDir = $null
            originalDir = '.'
            status = if ($Reason) { 'rolled_back' } else { 'stable' }
            switchedAt = (Get-Date).ToUniversalTime().ToString('o')
            pendingAttempts = 0
        }
        if ($Reason) {
            $payload.lastFailure = @{
                at = (Get-Date).ToUniversalTime().ToString('o')
                failedDir = '.'
                reason = $Reason
            }
        }
        $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
        [System.IO.File]::WriteAllText($tmp, ($payload | ConvertTo-Json -Depth 4), $utf8NoBom)
        Move-Item -LiteralPath $tmp -Destination $statePath -Force
    }
}

function Start-StudioBackgroundProcess([string]$NodeExe, [string]$DataDir, [string]$InstanceId) {
    $startInfo = [System.Diagnostics.ProcessStartInfo]::new()
    $startInfo.FileName = $NodeExe
    $startInfo.Arguments = '--input-type=module -'
    $startInfo.WorkingDirectory = $PSScriptRoot
    $startInfo.UseShellExecute = $false
    $startInfo.CreateNoWindow = $true
    $startInfo.RedirectStandardInput = $true
    $startInfo.RedirectStandardOutput = $true
    $startInfo.RedirectStandardError = $true
    $startInfo.EnvironmentVariables['ZHIMO_LAUNCH_LOG_DIR'] = $DataDir
    $startInfo.EnvironmentVariables['ZHIMO_INSTANCE_ID'] = $InstanceId

    # Pass the log file handles to the server so it can outlive the launcher.
    $starter = [System.Diagnostics.Process]::Start($startInfo)
    try {
        $output = $starter.StandardOutput.ReadToEndAsync()
        $errors = $starter.StandardError.ReadToEndAsync()
        $starter.StandardInput.Write(@'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { closeSync, openSync } from 'node:fs'
import { join } from 'node:path'

const directory = process.env.ZHIMO_LAUNCH_LOG_DIR
delete process.env.ZHIMO_LAUNCH_LOG_DIR
const logs = []
try {
  for (const file of ['server.log', 'server.err.log']) logs.push(openSync(join(directory, file), 'w'))
  const server = spawn(process.execPath, ['build/server/main.js'], {
    detached: true, windowsHide: true, stdio: ['ignore', ...logs],
  })
  await once(server, 'spawn')
  process.stdout.write(String(server.pid))
  server.unref()
} finally {
  for (const log of logs) closeSync(log)
}
'@)
        $starter.StandardInput.Close()
        $starter.WaitForExit()
        $childId = 0
        if ($starter.ExitCode -ne 0 -or ![int]::TryParse($output.GetAwaiter().GetResult(), [ref]$childId) -or $childId -le 0) {
            $detail = $errors.GetAwaiter().GetResult().Trim()
            throw "无法启动知墨后台。$detail"
        }
        Get-Process -Id $childId -ErrorAction SilentlyContinue
    } finally {
        $starter.Dispose()
    }
}

function Start-StudioOnce([string]$NodeExe) {
    $dataDir = Get-ActiveDataDir
    $null = New-Item -ItemType Directory -Path $dataDir -Force
    $expectedId = [Guid]::NewGuid().ToString()
    $instance = Start-StudioBackgroundProcess $NodeExe $dataDir $expectedId
    $limit = (Get-Date).AddSeconds(30)
    while ($true) {
        $ready = Get-StudioHealth
        if ($ready.instanceId -eq $expectedId -and $ready.bootId) { break }
        if (-not $instance -or $instance.HasExited -or (Get-Date) -gt $limit) {
            if ($instance -and -not $instance.HasExited) {
                try { $instance.Kill() } catch {}
            }
            return @{ Ready = $false; DataDir = $dataDir }
        }
        Start-Sleep -Milliseconds 250
    }
    Set-Content -LiteralPath $instancePath -Value $expectedId -Encoding ASCII -NoNewline
    if (-not (Test-StudioVersion $ready)) {
        throw '知墨后台与当前版本不匹配。请在 studio 目录运行 npm.cmd run build，然后重新启动知墨。'
    }
    return @{ Ready = $true; DataDir = $dataDir }
}

if ($StopServer) {
    Stop-StudioServer
    return
}

if ($Rollback) {
    Stop-StudioServer
    Invoke-NativeRollback ''
    Write-Output "Rolled back to default library: $defaultDir"
    if ($NoBrowser) { return }
}

$serverFile = Get-Item -LiteralPath 'build/server/main.js' -ErrorAction SilentlyContinue
if (-not $serverFile -or -not (Test-Path -LiteralPath 'dist/index.html' -PathType Leaf)) {
    throw 'Run npm.cmd run build in studio before launching.'
}
$version = (Get-Content -LiteralPath 'package.json' -Raw -Encoding UTF8 | ConvertFrom-Json).version
$health = Get-StudioHealth
# A running Node process can serve a newly built page with its old in-memory routes.
$owned = Test-StudioOwner $health
$rebuilt = $owned -and $serverFile.LastWriteTimeUtc -gt (Get-Item -LiteralPath $instancePath -Force).LastWriteTimeUtc
if (-not (Test-StudioVersion $health) -or $rebuilt) {
    $node = (Get-Command node.exe).Source
    if ($health) {
        if (-not $owned) { throw "端口 $port 正在运行其他版本的知墨。请先退出原来的知墨后台，再启动新版。" }
        Stop-StudioServer -UpdateInstanceId $health.instanceId
    }
    $beforeState = Read-SwitchState
    $wasPending = ($null -ne $beforeState -and $beforeState.status -eq 'pending')
    $attempt = Start-StudioOnce $node
    if (-not $attempt.Ready) {
        $afterState = Read-SwitchState
        if (-not $env:ZHIMO_DATA_DIR -and ($wasPending -or ($null -ne $afterState -and ($afterState.status -eq 'pending' -or $afterState.status -eq 'rolled_back')))) {
            if ($null -ne $afterState -and $afterState.status -eq 'pending') {
                Invoke-NativeRollback '新资料库启动健康检查失败，已自动回退到原资料库。'
            }
            $retry = Start-StudioOnce $node
            if (-not $retry.Ready) {
                throw "Startup failed after automatic rollback. Check $($retry.DataDir)/server.err.log"
            }
        } else {
            throw "Startup failed. Check $($attempt.DataDir)/server.err.log"
        }
    }
}
if ($NoBrowser) { Write-Output $base } else { Start-Process -FilePath $base }
