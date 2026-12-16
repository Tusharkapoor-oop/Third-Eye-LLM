# Enumerate visible top-level windows, one per line, as "hwnd|processName|title".
#
# The handle comes first because it is the only stable identity a window has.
# Titles change constantly — a terminal retitles itself as the agent works, a
# browser appends an unread marker — so diffing on title invents windows that
# were never created. Diff on the handle; read the title only to describe it.
#
# Used by the background, window and open-window tests.
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class WinEnum {
  public delegate bool EnumProc(IntPtr h, IntPtr p);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr p);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr h);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr h, out int pid);
}
"@
$results = New-Object System.Collections.ArrayList
[WinEnum]::EnumWindows({
  param($h, $p)
  if ([WinEnum]::IsWindowVisible($h) -and [WinEnum]::GetWindowTextLength($h) -gt 0) {
    $sb = New-Object System.Text.StringBuilder 512
    [void][WinEnum]::GetWindowText($h, $sb, 512)
    $procId = 0
    [void][WinEnum]::GetWindowThreadProcessId($h, [ref]$procId)
    $name = "?"
    try { $name = (Get-Process -Id $procId -ErrorAction Stop).ProcessName } catch { }
    # Titles can contain the separator; the two leading fields never can.
    [void]$results.Add("$($h.ToInt64())|$name|$($sb.ToString())")
  }
  return $true
}, [IntPtr]::Zero) | Out-Null
$results | ForEach-Object { $_ }
