# The pinned Blood package ships one Win32 presentation backend. Select our
# small DIB presenter in a private build tree. Never write to Blood's cache.
function New-HemoQuotaBuildTree {
    param([string]$Root, [string]$Stage)

    $appDir = New-Item -ItemType Directory -Path (Join-Path $Stage "app")
    Copy-Item -LiteralPath "$Root/src","$Root/ffi" -Destination $appDir -Recurse
    $manifest = Get-Content -LiteralPath "$Root/package.blood" -Raw
    # The same locked sources are now workspace members. External grant fields
    # are invalid on a local dependency. The original manifest is checked first.
    $manifest = $manifest.Replace("source: .Blood, ", "").Replace(', allow_callbacks: ["blood_ui_live_relayout_cb"]', '')
    Set-Content -LiteralPath "$appDir/package.blood" -Value $manifest -NoNewline
    Set-Content -LiteralPath "$Stage/workspace.blood" -Value 'Workspace { members: ["app", "pkg/**"] }'

    foreach ($name in @("ui", "ui.app", "abi", "ui.authority", "ui.doc", "ui.handoff", "ui.render_plan", "ui.tokens")) {
        $info = & blood pkg info $name --json | ConvertFrom-Json
        if ($LASTEXITCODE -ne 0 -or !$info.cached) { throw "Missing locked Blood package $name. Run blood pkg fetch --frozen." }
        $path = "pkg/" + $name.Replace(".", "/")
        if ($info.source.path -ne $path) { throw "Unexpected package path for $name." }
        if ($name -eq "ui" -and $info.source.hash -ne "blake3:2d8c5fc9a8c72a319e504cd822a4dd6c45770d2f3694f727d7c91d4114fbfb63") {
            throw "The Blood UI packet ABI has changed. Check ffi/paint_win.c or build with -D3D12."
        }
        $dest = Join-Path $Stage $path
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dest) | Out-Null
        Copy-Item -LiteralPath $info.cache_path -Destination $dest -Recurse
    }
    $ui = Join-Path $Stage "pkg/ui"
    Copy-Item -LiteralPath "$Root/ffi/paint_win.c" -Destination "$ui/win/"
    # The external lock contains runtime deps only. Build the app, not upstream tests.
    $pkg = (Get-Content -LiteralPath "$ui/package.blood" -Raw).
        Replace('test_deps: [Dep { name: "verify" }]', '').
        Replace('win/d3d12_win.c', 'win/paint_win.c').
        Replace('"d3d12", "dxgi",', '"windowscodecs", "comctl32",').
        Replace('"dcomp", ', '')
    Set-Content -LiteralPath "$ui/package.blood" -Value $pkg -NoNewline
    # Use the host's existing HWND path instead of creating a DComp target first.
    $shell = (Get-Content -LiteralPath "$ui/win/shell_win.c" -Raw).
        Replace('bool try_dcomp = SUCCEEDED(DCompositionCreateDevice(NULL, &DCOMP_IID_Device, (void **)&dcomp_dev)) && dcomp_dev != NULL;', 'bool try_dcomp = false;').
        Replace('return UI_CAP_WIN_ALL;', 'return UI_CAP_WIN_ALL & ~UI_CAP_EXTERNAL_TEX;').
        Replace('Blood + owned D3D12', 'Blood + DIB').Replace('GPU submit:', 'CPU paint:')
    Set-Content -LiteralPath "$ui/win/shell_win.c" -Value $shell -NoNewline
    # The initial atlas is already zeroed by calloc. Do not touch 4 MiB of
    # unused pages when opening a window. Later glyph resets still clear it.
    $text = (Get-Content -LiteralPath "$ui/win/text_win.c" -Raw).
        Replace('memset(t->atlas, 0,', 'if (t->shelf_y) memset(t->atlas, 0,')
    Set-Content -LiteralPath "$ui/win/text_win.c" -Value $text -NoNewline
}
