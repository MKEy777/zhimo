param([switch]$NoBrowser, [switch]$StopServer)

$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
$port = if ($env:ZHIMO_PORT) { [int]$env:ZHIMO_PORT } else { 18769 }
$base = "http://127.0.0.1:$port"
function Test-StudioReady {
    try {
        $health = Invoke-RestMethod -Uri "$base/api/health" -TimeoutSec 2
        return $health.app -eq 'zhimo-studio'
    } catch { return $false }
}
if ($StopServer) {
    if (Test-StudioReady) {
        $null = Invoke-RestMethod -Method Post -Uri "$base/api/quit" -Headers @{ 'X-Zhimo' = 'studio' } -ContentType 'application/json' -Body '{}' -TimeoutSec 5
        $limit = (Get-Date).AddSeconds(10)
        while (Test-StudioReady) {
            if ((Get-Date) -gt $limit) { throw 'Shutdown timed out.' }
            Start-Sleep -Milliseconds 200
        }
    }
    return
}
if (-not (Test-StudioReady)) {
    $node = (Get-Command node.exe).Source
    if (-not (Test-Path -LiteralPath 'dist/index.html') -or -not (Test-Path -LiteralPath 'build/server/main.js')) {
        throw 'Run npm.cmd run build in studio before launching.'
    }
    $dataDir = if ($env:ZHIMO_DATA_DIR) { $env:ZHIMO_DATA_DIR } else { Join-Path $PSScriptRoot '.local' }
    $null = New-Item -ItemType Directory -Path $dataDir -Force
    $instance = Start-Process -FilePath $node -ArgumentList 'build/server/main.js' -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $dataDir 'server.log') -RedirectStandardError (Join-Path $dataDir 'server.err.log')
    $limit = (Get-Date).AddSeconds(30)
    while (-not (Test-StudioReady)) {
        if ($instance.HasExited -or (Get-Date) -gt $limit) { throw "Startup failed. Check $dataDir/server.err.log" }
        Start-Sleep -Milliseconds 250
    }
}
if ($NoBrowser) { Write-Output $base } else { Start-Process -FilePath $base }
