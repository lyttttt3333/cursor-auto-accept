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

function Get-CursorProcs {
    @(Get-CimInstance Win32_Process -Filter "Name='Cursor.exe'" -ErrorAction SilentlyContinue)
}

function Test-CdpUp {
    param([int]$P)
    try {
        Invoke-WebRequest -Uri "http://127.0.0.1:$P/json/version" -UseBasicParsing -TimeoutSec 2 | Out-Null
        return $true
    } catch {
        return $false
    }
}

if (Test-CdpUp -P $Port) {
    Write-Host "CDP endpoint already live on port $Port. Nothing to do."
    exit 0
}

# CDP only attaches at process start, so every existing Cursor process must exit first.
$existing = Get-CursorProcs
if ($existing.Count -gt 0) {
    if (-not $Force) {
        Write-Warning "Cursor is already running ($($existing.Count) processes). Save your work, then re-run with -Force to close and relaunch."
        exit 1
    }

    # Ask the main windows to close first. A hard Stop-Process leaves Electron's
    # single-instance lock and IPC socket behind, and the next launch then hands
    # its session off to a stale owner and exits -- losing the debug flag.
    Write-Host "Closing $($existing.Count) running Cursor processes (graceful)..."
    foreach ($p in (Get-Process -Name 'Cursor' -ErrorAction SilentlyContinue)) {
        if ($p.MainWindowHandle -ne 0) { $null = $p.CloseMainWindow() }
    }

    $deadline = (Get-Date).AddSeconds(20)
    while ((Get-CursorProcs).Count -gt 0 -and (Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 500
    }

    $stragglers = Get-CursorProcs
    if ($stragglers.Count -gt 0) {
        Write-Host "  $($stragglers.Count) processes did not exit; forcing."
        Get-Process -Name 'Cursor' -ErrorAction SilentlyContinue | Stop-Process -Force
        Start-Sleep -Seconds 2
    }

    # Give Electron time to release the single-instance lock before relaunching.
    Start-Sleep -Seconds 3
}

Write-Host "Starting Cursor with --remote-debugging-port=$Port ..."
Start-Process -FilePath $cursorBin -ArgumentList "--remote-debugging-port=$Port"

$live = $false
for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Seconds 1
    if (Test-CdpUp -P $Port) { $live = $true; break }
}

if (-not $live) {
    Write-Warning "Cursor launched, but port $Port did not respond within 40s."
    Write-Warning "Close every Cursor window manually, confirm no Cursor.exe remains, then retry."
    exit 1
}

# The endpoint can come up and then vanish if Cursor relaunches itself without
# our flag, so confirm the flag actually survived on a live process.
Start-Sleep -Seconds 5
$flagged = @(Get-CursorProcs | Where-Object { $_.CommandLine -like "*remote-debugging-port=$Port*" })

if ($flagged.Count -eq 0 -or -not (Test-CdpUp -P $Port)) {
    Write-Warning "Cursor restarted without the debug flag, so port $Port is gone."
    Write-Warning "This happens when a stale instance or an auto-relaunch takes over the session."
    Write-Warning "Fix: fully exit Cursor (File > Exit and check Task Manager for Cursor.exe), then rerun this script."
    exit 1
}

Write-Host ""
Write-Host "CDP endpoint is live and stable on port $Port ($($flagged.Count) flagged process(es))."
Write-Host "Now run in this same window or another terminal:  .\start-auto-accept.ps1"
exit 0
