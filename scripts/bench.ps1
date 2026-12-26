[CmdletBinding()]
param(
    [string]$ExePath = "",
    [string]$OutDir = ""
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot "env.ps1")

if ([string]::IsNullOrWhiteSpace($ExePath)) {
    $ExePath = Join-Path $repoRoot "target\HemoQuota.exe"
}
if (-not (Test-Path $ExePath)) {
    throw "Executable not found: $ExePath (run scripts/build.ps1 first)"
}
if ([string]::IsNullOrWhiteSpace($OutDir)) {
    $OutDir = Join-Path $env:TEMP "hemoquota-bench"
}
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

$info = Get-Item $ExePath
Write-Host ("=== BINARY ===`nPath: {0}`nSize: {1:N0} bytes ({2:N1} KB / {3:N2} MB)" -f `
    $info.FullName, $info.Length, ($info.Length / 1KB), ($info.Length / 1MB))

Write-Host "`n=== PE IMPORTS ==="
$imports = (& llvm-readobj --coff-imports $ExePath | Select-String "Name:" | ForEach-Object { $_.Line.Trim() })
$imports | ForEach-Object { Write-Host "  $_" }

Write-Host "`n=== HEADLESS RENDER BENCHMARK ==="
$pngOut = Join-Path $OutDir "bench-demo-zh.png"
$sw = [System.Diagnostics.Stopwatch]::StartNew()
& $ExePath --headless-render $pngOut --frames 2 --demo --lang zh
$exitCode = $LASTEXITCODE
$sw.Stop()
Write-Host "Headless exit=$exitCode wall=$($sw.ElapsedMilliseconds)ms"
if (Test-Path $pngOut) {
    $pngLen = (Get-Item $pngOut).Length
    Write-Host "PNG written: $pngOut ($pngLen bytes)"
}
