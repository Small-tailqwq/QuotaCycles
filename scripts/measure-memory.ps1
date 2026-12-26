# Run against real local logs and normal provider settings in an isolated APPDATA.
# Only the processes launched here are controlled. The user's running instance is untouched.
[CmdletBinding()]
param(
    [string]$ExePath = (Join-Path $PSScriptRoot "../target/HemoQuota.exe"),
    [string]$BaselinePath,
    [ValidateRange(10, 3600)][int]$SecondsPerView = 135,
    [string]$CsvPath
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
if (!$IsWindows -or ![Environment]::Is64BitProcess) { throw "Requires Windows x64 and PowerShell 7." }
if (!("HqProbe" -as [type])) {
    Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class HqProbe {
    [StructLayout(LayoutKind.Sequential)]
    public struct Counters {
        public uint Size, PageFaults;
        public ulong PeakWS, WS, PeakPaged, Paged, PeakNonPaged, NonPaged;
        public ulong Pagefile, PeakPagefile, Commit, PrivateWS, SharedCommit;
    }
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool K32GetProcessMemoryInfo(IntPtr process, ref Counters result, uint size);
    public static Counters Read(IntPtr process) {
        var m = new Counters { Size = (uint)Marshal.SizeOf<Counters>() };
        if (!K32GetProcessMemoryInfo(process,ref m,m.Size) || m.PrivateWS == 0)
            throw new InvalidOperationException("PROCESS_MEMORY_COUNTERS_EX2 is unavailable.");
        return m;
    }

    delegate bool Visitor(IntPtr hwnd, IntPtr arg);
    [DllImport("user32.dll")] static extern bool EnumWindows(Visitor visit, IntPtr data);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern int GetClassNameW(IntPtr h, [Out,MarshalAs(UnmanagedType.LPWStr)] StringBuilder name, int n);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder title, int n);
    [DllImport("user32.dll")] static extern bool PostMessageW(IntPtr h, uint msg, IntPtr wp, IntPtr lp);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x,int y,int w,int ht,uint flags);
    public static IntPtr Find(int pid, bool tray) {
        IntPtr result = IntPtr.Zero;
        var title = new StringBuilder(128);
        EnumWindows((h, arg) => {
            uint owner;
            GetWindowThreadProcessId(h, out owner);
            if (owner != pid) return true;
            if (tray) {
                GetClassNameW(h,title,title.Capacity);
                if (title.ToString() != "HemoQuotaTrayMsgWnd") return true;
            } else {
                if (!IsWindowVisible(h)) return true;
                GetWindowText(h,title,title.Capacity);
                if (title.ToString() != "HemoQuota") return true;
            }
            result = h;
            return false;
        },IntPtr.Zero);
        return result;
    }
    public static bool Toggle(int pid) {
        var tray = Find(pid,true);
        return tray != IntPtr.Zero && PostMessageW(tray,0x8041,(IntPtr)0x4851,(IntPtr)0x202);
    }
    public static void PlaceBehind(IntPtr h) {
        SetWindowPos(h,(IntPtr)1,0,0,0,0,0x13); // Keep the dashboard visible without covering other apps.
    }
}
"@
}

function Get-HemoQuotaPercentile([double[]]$Values, [double]$Quantile) {
    [Array]::Sort($Values)
    [math]::Round($Values[[math]::Ceiling($Values.Length * $Quantile) - 1] / 1MB, 2)
}

function Measure-HemoQuotaPhase($Process, [string]$Build, [string]$Phase, [int]$Seconds) {
    $foreground = $Phase -eq "Dashboard"
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $samples = [Collections.Generic.List[object]]::new()
    $placed = $false
    $nextCheck = 0
    while ($clock.Elapsed.TotalSeconds -lt $Seconds) {
        $Process.Refresh()
        if ($Process.HasExited) { throw "$Build exited during $Phase." }
        $elapsed = $clock.Elapsed.TotalSeconds
        if ($elapsed -ge $nextCheck) {
            $nextCheck = $elapsed + 1
            $handle = [HqProbe]::Find($Process.Id, $false)
            if ($foreground -and $handle -ne [IntPtr]::Zero -and !$placed) {
                [HqProbe]::PlaceBehind($handle)
                $placed = $true
            }
            if ($elapsed -ge 5 -and (($handle -ne [IntPtr]::Zero) -ne $foreground -or [HqProbe]::Find($Process.Id, $true) -eq [IntPtr]::Zero)) {
                throw "Unexpected window state during $Phase. Leave the test instance in its current view."
            }
        }
        $m = [HqProbe]::Read($Process.Handle)
        $samples.Add([pscustomobject]@{
            Build = $Build
            Phase = $Phase
            Seconds = [math]::Round($elapsed, 3)
            PrivateWS = $m.PrivateWS
            TotalWS = $m.WS
            Commit = $m.Commit
            CpuSeconds = $Process.TotalProcessorTime.TotalSeconds
        })
        Start-Sleep -Milliseconds 50
    }
    $stable = @($samples | Where-Object Seconds -ge 5)
    $cpu = ($stable[-1].CpuSeconds - $stable[0].CpuSeconds) / ($stable[-1].Seconds - $stable[0].Seconds)
    if ($CsvPath) { $samples | Export-Csv -LiteralPath $CsvPath -Append }
    [pscustomobject]@{
        Build = $Build
        Phase = $Phase
        PrivateMiB = Get-HemoQuotaPercentile $stable.PrivateWS .50
        P95MiB = Get-HemoQuotaPercentile $stable.PrivateWS .95
        MaxSampleMiB = Get-HemoQuotaPercentile $samples.PrivateWS 1
        TotalMiB = Get-HemoQuotaPercentile $stable.TotalWS .50
        CommitMiB = Get-HemoQuotaPercentile $stable.Commit .50
        CpuPct = [math]::Round(100 * $cpu / [Environment]::ProcessorCount, 3)
    }
}

$jobs = [ordered]@{}
if ($BaselinePath) { $jobs.Baseline = (Resolve-Path -LiteralPath $BaselinePath).Path }
$jobs.Candidate = (Resolve-Path -LiteralPath $ExePath).Path
if ($CsvPath -and (Test-Path -LiteralPath $CsvPath)) { throw "Choose a new CSV path to keep previous results." }
$temp = (Resolve-Path -LiteralPath ([IO.Path]::GetTempPath())).Path.TrimEnd('\')
$name = "HemoQuota-test-" + [Guid]::NewGuid().ToString("N")
$root = (New-Item -ItemType Directory -Path (Join-Path $temp $name)).FullName
try {
    $seed = New-Item -ItemType Directory -Path "$root/seed"
    foreach ($entry in @("HemoQuota/config.json", "HemoQuota/ledger.bin", "HemoQuota/codex-unit.txt", "WhereMyTokens/live-session.json")) {
        $source = Join-Path $env:APPDATA $entry
        if (Test-Path -LiteralPath $source -PathType Leaf) {
            $dest = Join-Path $seed $entry
            New-Item -ItemType Directory -Path (Split-Path $dest) -Force | Out-Null
            Copy-Item -LiteralPath $source -Destination $dest
        }
    }
    foreach ($build in $jobs.Keys) {
        $profile = Join-Path $root $build
        Copy-Item -LiteralPath $seed -Destination $profile -Recurse
        $info = [Diagnostics.ProcessStartInfo]::new($jobs[$build])
        $info.UseShellExecute = $false
        $info.CreateNoWindow = $true
        $info.Environment["APPDATA"] = $profile
        $p = [Diagnostics.Process]::Start($info)
        try {
            Write-Host "Measuring $build (PID $($p.Id)). Leave the test window and tray icon untouched."
            foreach ($phase in @("Tray", "Dashboard", "AfterClose")) {
                if ($phase -ne "Tray" -and ![HqProbe]::Toggle($p.Id)) { throw "Tray toggle failed." }
                $duration = if ($phase -eq "AfterClose") { 15 } else { $SecondsPerView }
                Measure-HemoQuotaPhase $p $build $phase $duration
            }
        } finally {
            if (!$p.HasExited) { $p.Kill(); $p.WaitForExit() }
            $p.Dispose()
        }
    }
} finally {
    $resolved = (Resolve-Path -LiteralPath $root).Path
    if ((Split-Path -Parent $resolved) -eq $temp -and (Split-Path -Leaf $resolved) -eq $name) {
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}
