# Render the drop and pulse at native Windows icon sizes and embed them in the PE.
param([Parameter(Mandatory)][string]$Path)
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Drawing
if (-not ('HqIconResource' -as [type])) {
    Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class HqIconResource {
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    public static extern IntPtr BeginUpdateResource(string file, bool delete);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    public static extern bool UpdateResource(IntPtr handle, IntPtr type, IntPtr id, ushort lang, byte[] data, uint length);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    public static extern bool EndUpdateResource(IntPtr handle, bool discard);
}
"@
}
function Write-HemoQuotaResource([int]$type, [int]$id, [byte[]]$data) {
    if (![HqIconResource]::UpdateResource($handle, $type, $id, 0, $data, $data.Length)) {
        throw [ComponentModel.Win32Exception]::new()
    }
}
$sizes = 16,20,24,32,40,48,64,128,256
$handle = [HqIconResource]::BeginUpdateResource((Resolve-Path $Path).Path, $false)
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
    $discard = $false
} finally {
    $writer.Dispose()
    $group.Dispose()
    $drop.Dispose()
    $fill.Dispose()
    if (![HqIconResource]::EndUpdateResource($handle,$discard)) { throw [ComponentModel.Win32Exception]::new() }
}
