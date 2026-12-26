# Prefer an explicit LLVM install, otherwise use the current PATH or a local tools directory.
$bloodBin = Join-Path $env:LOCALAPPDATA "Programs\Blood\bin"
$llvmBin = $env:LLVM_BIN
if (!$llvmBin -and !(Get-Command clang -ErrorAction SilentlyContinue)) {
    $llvmBin = Get-Item "D:\code\llvm\clang+llvm-23.*-x86_64-pc-windows-msvc\bin" -ErrorAction SilentlyContinue |
        Sort-Object Name -Descending | Select-Object -First 1 -ExpandProperty FullName
}
$entries = @()
if (Test-Path $bloodBin) { $entries += $bloodBin }
if ($llvmBin -and (Test-Path $llvmBin)) { $entries += $llvmBin }
if ($entries.Count -gt 0) {
    $env:Path = ($entries -join ';') + ';' + $env:Path
}
