# Start the auto-accept watcher (Windows).
# Requires Cursor to already be running with --remote-debugging-port.

param(
    [int]$Port = $(if ($env:CDP_PORT) { [int]$env:CDP_PORT } else { 9222 }),
    [int]$PollMs = $(if ($env:POLL_MS) { [int]$env:POLL_MS } else { 300 })
)

$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

# `npm` / `node` are not on PATH inside Cursor's integrated terminal, so resolve explicitly.
$nodeExe = 'C:\Program Files\nodejs\node.exe'
if (-not (Test-Path $nodeExe)) {
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if (-not $cmd) { Write-Error 'node.exe not found. Install Node.js >= 18.'; exit 1 }
    $nodeExe = $cmd.Source
}

if (-not (Test-Path (Join-Path $PSScriptRoot 'node_modules'))) {
    Write-Error 'node_modules missing. Run: & "C:\Program Files\nodejs\npm.cmd" install'
    exit 1
}

try {
    Invoke-WebRequest -Uri "http://127.0.0.1:$Port/json/version" -UseBasicParsing -TimeoutSec 3 | Out-Null
} catch {
    Write-Warning "Port $Port is not responding. Launch Cursor first: .\start-cursor-debug.ps1 -Force"
}

$env:CDP_PORT = $Port
$env:POLL_MS = $PollMs

Write-Host "Starting auto-accept (port $Port, poll ${PollMs}ms). Ctrl+C to stop."
& $nodeExe (Join-Path $PSScriptRoot 'auto-accept.js')
