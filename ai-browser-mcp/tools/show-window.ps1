# Show and foreground every top-level window owned by a process.
#
# Why this exists: the engine launches Chrome through a detached spawn with
# `windowsHide: true`, which passes STARTF_USESHOWWINDOW/SW_HIDE down the chain.
# Chrome therefore *creates* its main window already hidden — the process is
# running headed, owns a real window with the right title, and `IsWindowVisible`
# says false. Nothing inside the engine can fix that without changing how it
# spawns, so the window is shown explicitly after the fact.
#
#   powershell -File show-window.ps1 -Target 12345 [-TitleLike "*Example*"]
param(
  [Parameter(Mandatory = $true)][int]$Target,
  [string]$TitleLike = "*"
)

Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
using System.Collections.Generic;
public class WinShow {
  public delegate bool EnumProc(IntPtr h, IntPtr p);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr p);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr h, out int pid);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  public static List<string> ShowFor(int target) {
    var shown = new List<string>();
    EnumWindows((h, p) => {
      int pid; GetWindowThreadProcessId(h, out pid);
      if (pid != target) return true;
      // Only real top-level frames, not IME helpers and other owned popups.
      if (GetWindow(h, 4 /* GW_OWNER */) != IntPtr.Zero) return true;
      var sb = new StringBuilder(512); GetWindowText(h, sb, 512);
      string title = sb.ToString();
      if (title.Length == 0) return true;
      ShowWindow(h, 9 /* SW_RESTORE */);
      ShowWindow(h, 5 /* SW_SHOW */);
      BringWindowToTop(h);
      SetForegroundWindow(h);
      shown.Add(title);
      return true;
    }, IntPtr.Zero);
    return shown;
  }
}
"@

$results = [WinShow]::ShowFor($Target)
if ($results.Count -eq 0) {
  Write-Output "no window found for pid $Target"
  exit 1
}
$results | Where-Object { $_ -like $TitleLike } | ForEach-Object { Write-Output $_ }
exit 0
