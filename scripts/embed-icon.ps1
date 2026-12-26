# Embed the icon and opt into the Windows segment heap in the existing Blood manifest.
param([Parameter(Mandatory)][string]$Path)
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Drawing
if (-not ('HqIconResource' -as [type])) {
    Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class HqIconResource {
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern IntPtr LoadLibraryEx(string path, IntPtr file, uint flags);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern IntPtr FindResourceEx(IntPtr module, IntPtr type, IntPtr id, ushort lang);
    [DllImport("kernel32.dll")] static extern uint SizeofResource(IntPtr module, IntPtr res);
    [DllImport("kernel32.dll")] static extern IntPtr LoadResource(IntPtr module, IntPtr res);
    [DllImport("kernel32.dll")] static extern IntPtr LockResource(IntPtr res);
    [DllImport("kernel32.dll")] static extern bool FreeLibrary(IntPtr module);
    public static string ReadManifest(string path) {
        // Load as data only. Blood emits the application manifest as RT_MANIFEST/1/en-US.
        IntPtr module = LoadLibraryEx(path, IntPtr.Zero, 2);
        if (module == IntPtr.Zero) throw new System.ComponentModel.Win32Exception();
        try {
            IntPtr res = FindResourceEx(module, (IntPtr)24, (IntPtr)1, 1033);
            if (res == IntPtr.Zero) throw new System.ComponentModel.Win32Exception();
            IntPtr ptr = LockResource(LoadResource(module, res));
            if (ptr == IntPtr.Zero) throw new InvalidOperationException("Missing Blood manifest");
            return Marshal.PtrToStringUTF8(ptr, (int)SizeofResource(module, res));
        } finally { FreeLibrary(module); }
    }
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    public static extern IntPtr BeginUpdateResource(string file, bool delete);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    public static extern bool UpdateResource(IntPtr handle, IntPtr type, IntPtr id, ushort lang, byte[] data, uint length);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    public static extern bool EndUpdateResource(IntPtr handle, bool discard);
}
"@
}
function Write-HemoQuotaResource([int]$type, [int]$id, [byte[]]$data, [uint16]$lang = 0) {
    if (![HqIconResource]::UpdateResource($handle, $type, $id, $lang, $data, $data.Length)) {
        throw [ComponentModel.Win32Exception]::new()
    }
}
$sizes = 16,20,24,32,40,48,64,128,256
$exe = (Resolve-Path -LiteralPath $Path).Path
[xml]$manifest = [HqIconResource]::ReadManifest($exe)
$settings = $manifest.SelectSingleNode("//*[local-name()='windowsSettings']")
if (!$settings) { throw "Expected Blood windowsSettings in the application manifest." }
if (!$settings.SelectSingleNode("*[local-name()='heapType']")) {
    $heap = $manifest.CreateElement("heapType", "http://schemas.microsoft.com/SMI/2020/WindowsSettings")
    $heap.InnerText = "SegmentHeap"
    [void]$settings.AppendChild($heap)
}
$handle = [HqIconResource]::BeginUpdateResource($exe, $false)
if (!$handle) { throw [ComponentModel.Win32Exception]::new() }
$discard = $true
$group = [IO.MemoryStream]::new()
$writer = [IO.BinaryWriter]::new($group)
$drop = [Drawing.Drawing2D.GraphicsPath]::new()
$drop.AddBezier(50,3,40,21,11,44,11,62)
$drop.AddBezier(11,62,11,110,89,110,89,62)
$drop.AddBezier(89,62,89,44,60,21,50,3)
$fill = [Drawing.Drawing2D.LinearGradientBrush]::new([Drawing.Point]::new(32,16),[Drawing.Point]::new(72,93),[Drawing.Color]::FromArgb(255,79,96),[Drawing.Color]::FromArgb(176,9,54))
try {
    $writer.Write([uint16]0)
    $writer.Write([uint16]1)
    $writer.Write([uint16]$sizes.Count)
    foreach ($size in $sizes) {
        $bitmap = [Drawing.Bitmap]::new($size,$size)
        $gfx = [Drawing.Graphics]::FromImage($bitmap)
        $stream = [IO.MemoryStream]::new()
        $pen = [Drawing.Pen]::new([Drawing.Color]::White, $(if ($size -le 24) { 7 } else { 5 }))
        try {
            $gfx.SmoothingMode = 'AntiAlias'
            $gfx.PixelOffsetMode = 'HighQuality'
            $gfx.ScaleTransform(($size/100),($size/100))
            $gfx.FillPath($fill,$drop)
            $pen.LineJoin = 'Round'
            $pen.StartCap = $pen.EndCap = 'Round'
            $gfx.DrawLines($pen,[Drawing.Point[]]@(
                [Drawing.Point]::new(23,61),[Drawing.Point]::new(36,61),
                [Drawing.Point]::new(45,42),[Drawing.Point]::new(55,76),
                [Drawing.Point]::new(63,61),[Drawing.Point]::new(77,61)))
            $bitmap.Save($stream,[Drawing.Imaging.ImageFormat]::Png)
            Write-HemoQuotaResource 3 $size $stream.ToArray()
            $writer.Write([byte]($size % 256))
            $writer.Write([byte]($size % 256))
            $writer.Write([uint16]0)
            $writer.Write([uint16]1)
            $writer.Write([uint16]32)
            $writer.Write([uint32]$stream.Length)
            $writer.Write([uint16]$size)
        } finally {
            $pen.Dispose()
            $stream.Dispose()
            $gfx.Dispose()
            $bitmap.Dispose()
        }
    }
    Write-HemoQuotaResource 14 101 $group.ToArray()
    Write-HemoQuotaResource 24 1 ([Text.Encoding]::UTF8.GetBytes($manifest.OuterXml)) 1033
    $discard = $false
} finally {
    $writer.Dispose()
    $group.Dispose()
    $drop.Dispose()
    $fill.Dispose()
    if (![HqIconResource]::EndUpdateResource($handle,$discard)) { throw [ComponentModel.Win32Exception]::new() }
}
