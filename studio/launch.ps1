param([switch]$NoBrowser, [switch]$StopServer, [switch]$Rollback)

$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
$port = if ($env:ZHIMO_PORT) { [int]$env:ZHIMO_PORT } else { 18769 }
$base = "http://127.0.0.1:$port"
$defaultDir = Join-Path $PSScriptRoot '.local'
$statePath = Join-Path $defaultDir '.zhimo-library-state.json'

function Test-StudioReady([string]$ExpectedInstanceId) {
    try {
        $health = Invoke-RestMethod -Uri "$base/api/health" -TimeoutSec 2
        return $health.app -eq 'zhimo-studio' -and
            (-not $ExpectedInstanceId -or ($health.instanceId -eq $ExpectedInstanceId -and $health.bootId))
    } catch { return $false }
}

function Stop-StudioServer {
    if (Test-StudioReady) {
        $null = Invoke-RestMethod -Method Post -Uri "$base/api/quit" -Headers @{ 'X-Zhimo' = 'studio' } -ContentType 'application/json' -Body '{}' -TimeoutSec 5
        $limit = (Get-Date).AddSeconds(10)
        while (Test-StudioReady) {
            if ((Get-Date) -gt $limit) { throw 'Shutdown timed out.' }
            Start-Sleep -Milliseconds 200
        }
    }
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

function Start-StudioOnce([string]$NodeExe) {
    $dataDir = Get-ActiveDataDir
    $null = New-Item -ItemType Directory -Path $dataDir -Force
    $previousId = $env:ZHIMO_INSTANCE_ID
    $expectedId = [Guid]::NewGuid().ToString()
    try {
        $env:ZHIMO_INSTANCE_ID = $expectedId
        $instance = Start-Process -FilePath $NodeExe -ArgumentList 'build/server/main.js' -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $dataDir 'server.log') -RedirectStandardError (Join-Path $dataDir 'server.err.log')
    } finally {
        $env:ZHIMO_INSTANCE_ID = $previousId
    }
    $limit = (Get-Date).AddSeconds(30)
    while (-not (Test-StudioReady $expectedId)) {
        if ($instance.HasExited -or (Get-Date) -gt $limit) {
            if (-not $instance.HasExited) {
                try { Stop-Process -Id $instance.Id -Force -ErrorAction SilentlyContinue } catch {}
            }
            return @{ Ready = $false; DataDir = $dataDir }
        }
        Start-Sleep -Milliseconds 250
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

if (-not (Test-StudioReady)) {
    $node = (Get-Command node.exe).Source
    if (-not (Test-Path -LiteralPath 'dist/index.html') -or -not (Test-Path -LiteralPath 'build/server/main.js')) {
        throw 'Run npm.cmd run build in studio before launching.'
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
