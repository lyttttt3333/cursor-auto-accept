# Launch Cursor with Chrome DevTools Protocol debugging enabled (Windows).
# After Cursor opens, run .\start-auto-accept.ps1 in another terminal.

param(
    [int]$Port = $(if ($env:CDP_PORT) { [int]$env:CDP_PORT } else { 9222 }),
    [switch]$Force
)

$ErrorActionPreference = 'Stop'

$cursorBin = Join-Path $env:LOCALAPPDATA 'Programs\cursor\Cursor.exe'
if (-not (Test-Path $cursorBin)) {
    Write-Error "Cursor not found at $cursorBin"
    exit 1
}

# CDP only attaches at process start, so every existing Cursor process must exit first.
$existing = Get-Process -Name 'Cursor' -ErrorAction SilentlyContinue
if ($existing) {
    if (-not $Force) {
        Write-Warning "Cursor is already running ($($existing.Count) processes). Save your work, then re-run with -Force to close and relaunch."
        exit 1
    }
    Write-Host "Closing $($existing.Count) running Cursor processes..."
    $existing | Stop-Process -Force
    Start-Sleep -Seconds 3
}

Write-Host "Starting Cursor with --remote-debugging-port=$Port ..."
Start-Process -FilePath $cursorBin -ArgumentList "--remote-debugging-port=$Port"

for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Seconds 1
    try {
        $r = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/json/version" -UseBasicParsing -TimeoutSec 2
        Write-Host "CDP endpoint is live on port $Port."
        Write-Host ($r.Content)
        exit 0
    } catch {
        continue
    }
}

Write-Warning "Cursor launched, but port $Port did not respond within 30s. Check that no other process holds the port."
exit 1
