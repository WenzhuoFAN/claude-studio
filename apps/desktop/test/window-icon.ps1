# Exercise a real Electron window. File/shortcut icons alone cannot establish
# what Windows receives from the running application.
param(
  [Parameter(Mandatory)][string]$Executable,
  [Parameter(Mandatory)][string]$OutputDir,
  [string]$Shortcut
)
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class StudioWindowIcon {
  [DllImport("user32.dll", EntryPoint = "SendMessageW")]
  public static extern IntPtr SendMessage(IntPtr window, uint msg, IntPtr kind, IntPtr dpi);
  [DllImport("user32.dll", EntryPoint = "GetClassLongPtrW")]
  public static extern IntPtr GetClassLongPtr(IntPtr window, int index);
  // Read the same window property store that Explorer uses when pinning.
  [StructLayout(LayoutKind.Sequential)]
  struct PropertyKey { public Guid format; public uint id; }
  [StructLayout(LayoutKind.Explicit, Size = 24)]
  struct Variant {
    [FieldOffset(0)] public ushort type;
    [FieldOffset(8)] public IntPtr value;
  }
  [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IPropertyStore {
    void GetCount(out uint count);
    void GetAt(uint index, out PropertyKey key);
    void GetValue(ref PropertyKey key, out Variant value);
  }
  [DllImport("shell32.dll", PreserveSig = false)]
  static extern void SHGetPropertyStoreForWindow(IntPtr hwnd, ref Guid iid, out IPropertyStore store);
  [DllImport("ole32.dll")]
  static extern int PropVariantClear(ref Variant value);
  public static string AppProperty(IntPtr hwnd, uint id) {
    Guid iid = typeof(IPropertyStore).GUID;
    SHGetPropertyStoreForWindow(hwnd, ref iid, out var store);
    try {
      var key = new PropertyKey { format = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), id = id };
      store.GetValue(ref key, out var prop);
      try { return prop.type == 31 ? Marshal.PtrToStringUni(prop.value) : ""; }
      finally { PropVariantClear(ref prop); }
    } finally { Marshal.ReleaseComObject(store); }
  }
}
'@
$exe = (Resolve-Path $Executable).Path
$launch = $exe
if ($Shortcut) {
  $launch = (Resolve-Path $Shortcut).Path
  $link = (New-Object -ComObject WScript.Shell).CreateShortcut($launch)
  if ($link.TargetPath -ne $exe) { throw 'Unexpected shortcut target' }
}
New-Item -ItemType Directory -Force -Path $OutputDir | Out-Null
$ico = [IO.File]::ReadAllBytes((Resolve-Path (Join-Path $PSScriptRoot '..\build\icon.ico')).Path)
function Get-ReferenceFrame([int]$Side) {
  # All Starweave ICO frames are PNGs. Match the real pixel size, including
  # the separately rendered 16px icon, without rescaling either sample.
  for ($i = 0; $i -lt [BitConverter]::ToUInt16($ico, 4); $i++) {
    $p = 6 + 16 * $i
    if ($ico[$p] -ne ($Side % 256)) { continue }
    $length = [BitConverter]::ToInt32($ico, $p + 8)
    $offset = [BitConverter]::ToInt32($ico, $p + 12)
    $stream = [IO.MemoryStream]::new($ico, $offset, $length, $false)
    try {
      $image = [System.Drawing.Bitmap]::FromStream($stream)
      try { return $image.Clone() } finally { $image.Dispose() }
    } finally { $stream.Dispose() }
  }
  throw "No reference icon of size $Side"
}
function Measure-StudioIcon([string]$Name, [System.Drawing.Icon]$Icon) {
  $image = $Icon.ToBitmap()
  try {
    $image.Save((Join-Path $OutputDir "$Name.png"), [System.Drawing.Imaging.ImageFormat]::Png)
    $side = $image.Width
    $expected = Get-ReferenceFrame $side
    try {
      # Compare RGB premultiplied by alpha, plus the alpha channel itself.
      $diff = 0.0
      for ($y = 0; $y -lt $side; $y++) {
        for ($x = 0; $x -lt $side; $x++) {
          $a = $image.GetPixel($x, $y)
          $b = $expected.GetPixel($x, $y)
          $diff += [Math]::Abs([int]$a.A - [int]$b.A)
          foreach ($c in 'R','G','B') {
            $diff += [Math]::Abs(([int]$a.$c * [int]$a.A - [int]$b.$c * [int]$b.A) / 255.0)
          }
        }
      }
      $score = [Math]::Round($diff / ($side * $side * 4), 2)
      Write-Host "$Name $($image.Width)x$($image.Height) mean pixel error $score / 255"
      return $score
    } finally { $expected.Dispose() }
  } finally { $image.Dispose() }
}
$failures = @()
$exeIcon = [System.Drawing.Icon]::ExtractAssociatedIcon($exe)
try {
  if ((Measure-StudioIcon 'executable' $exeIcon) -gt 20) { $failures += 'executable' }
} finally { $exeIcon.Dispose() }
$profileRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('studio-icon-' + [guid]::NewGuid())
$oldProfile = $env:MAO_USER_DATA
$env:MAO_USER_DATA = $profileRoot
$guest = Join-Path $profileRoot 'data\account-profiles\guest'
New-Item -ItemType Directory -Force -Path $guest | Out-Null
Set-Content -LiteralPath "$guest\settings.json" -Value '{"minimizeToTray":false,"geminiBackground":false}' -Encoding utf8NoBOM
try {
  $process = Start-Process -FilePath $launch -PassThru
  if (!$process -or $process.Path -ne $exe) {
    $process = $null
    throw 'The shortcut did not start the expected executable'
  }
  $deadline = (Get-Date).AddSeconds(60)
  do {
    Start-Sleep -Milliseconds 300
    $process.Refresh()
    if ($process.HasExited) { throw "Studio exited before displaying its window" }
  } until ($process.MainWindowHandle -ne 0 -or (Get-Date) -gt $deadline)
  if ($process.MainWindowHandle -eq 0) { throw "Studio did not display a window" }
  Start-Sleep -Seconds 2
  $process.Refresh()
  $hwnd = $process.MainWindowHandle
  Write-Host "Window $($process.MainWindowTitle) PID $($process.Id)"
  foreach ($kind in 0,1,2) {
    $name = @('window-small','window-large','window-small2')[$kind]
    $handle = [StudioWindowIcon]::SendMessage($hwnd, 0x007F, [IntPtr]$kind, [IntPtr]::Zero)
    if ($handle -eq [IntPtr]::Zero) {
      Write-Host "$name uses the window class icon"
      $handle = [StudioWindowIcon]::GetClassLongPtr($hwnd, @(-34,-14,-34)[$kind])
    }
    if ($handle -eq [IntPtr]::Zero) { $failures += "$name missing"; continue }
    $icon = [System.Drawing.Icon]::FromHandle($handle)
    try {
      if ((Measure-StudioIcon $name $icon) -gt 20) { $failures += $name }
    } finally { $icon.Dispose() }
  }
  # A hosted runner may not have a logged-in Explorer session. When present,
  # capture only the Starweave taskbar button identified by UI Automation.
  try {
    Add-Type -AssemblyName UIAutomationClient
    $bar = [System.Windows.Automation.AutomationElement]::RootElement.FindFirst(
      [System.Windows.Automation.TreeScope]::Children,
      [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ClassNameProperty, 'Shell_TrayWnd'))
    if ($bar) {
      $elements = $bar.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition)
      $button = $elements | Where-Object { $_.Current.Name -like 'Starweave Studio*' } | Select-Object -First 1
      if ($button) {
        $r = $button.Current.BoundingRectangle
        Write-Host "Taskbar button $($button.Current.Name) $r"
        if ($r.Width -gt 0 -and $r.Height -gt 0 -and $r.Width -lt 400 -and $r.Height -lt 180) {
          $shot = [System.Drawing.Bitmap]::new([int]$r.Width, [int]$r.Height)
          $g = [System.Drawing.Graphics]::FromImage($shot)
          try {
            $g.CopyFromScreen([int]$r.Left, [int]$r.Top, 0, 0, $shot.Size)
            $shot.Save((Join-Path $OutputDir 'taskbar.png'), [System.Drawing.Imaging.ImageFormat]::Png)
          } finally { $g.Dispose(); $shot.Dispose() }
        }
      } else { Write-Host 'Taskbar button not available' }
    } else { Write-Host 'No Explorer taskbar on the runner' }
  } catch { Write-Host "Taskbar UI unavailable: $($_.Exception.Message)" }
  $id = [StudioWindowIcon]::AppProperty($hwnd, 5)
  $iconResource = [StudioWindowIcon]::AppProperty($hwnd, 3)
  $command = [StudioWindowIcon]::AppProperty($hwnd, 2)
  $display = [StudioWindowIcon]::AppProperty($hwnd, 4)
  Write-Host "Taskbar properties: appId=[$id] icon=[$iconResource] command=[$command] display=[$display]"
  $expectedIcon = Join-Path (Split-Path $exe) 'resources\StarweaveStudio.ico'
  if ((Get-FileHash $expectedIcon).Hash -ne (Get-FileHash (Join-Path $PSScriptRoot '..\build\icon.ico')).Hash) { $failures += 'packaged icon' }
  if ($Shortcut -and (New-Object -ComObject WScript.Shell).CreateShortcut($launch).IconLocation -ne "$expectedIcon,0") {
    $failures += 'installed shortcut'
  }
  if ($id -ne 'io.github.claude-studio' -or $iconResource -ne "$expectedIcon,0" -or
      $command -ne ('"' + $exe + '"') -or $display -ne 'Starweave Studio') { $failures += 'taskbar relaunch properties' }
} finally {
  $env:MAO_USER_DATA = $oldProfile
  if ($process -and !$process.HasExited) {
    $null = $process.CloseMainWindow()
    if (!$process.WaitForExit(10000)) { $process.Kill($true); $process.WaitForExit() }
  }
  Remove-Item -LiteralPath $profileRoot -Force -Recurse -ErrorAction SilentlyContinue
}
if ($failures.Count) { throw "Unexpected application icons: $($failures -join ', ')" }
Write-Host 'PASS Starweave executable and running window icons'
