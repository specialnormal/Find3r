# Starts Find3r.exe, takes a picture of its window, closes it as a person would and reports what it saw as JSON.
# `bun run smoke:windows` calls it and judges the report. For Windows PowerShell 5.1, which every Windows has and whose
# C# compiler knows System.Drawing.
param(
  [Parameter(Mandatory = $true)][string]$Program,
  [Parameter(Mandatory = $true)][string]$Picture,
  [Parameter(Mandatory = $true)][string]$Report
)
$ErrorActionPreference = 'Stop'

Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;

public class Shot { public int Width, Height, Color; public double Share; }
public static class Camera {
  [StructLayout(LayoutKind.Sequential)] struct Rect { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window, out Rect rect);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr window, IntPtr to, uint flag);

  public static Shot Take(IntPtr window, string path) {
    SetProcessDPIAware();
    Rect rect; GetWindowRect(window, out rect);
    Shot shot = new Shot(); shot.Width = rect.Right - rect.Left; shot.Height = rect.Bottom - rect.Top;
    if (shot.Width <= 0 || shot.Height <= 0) return shot;
    using (Bitmap image = new Bitmap(shot.Width, shot.Height, PixelFormat.Format32bppRgb)) {
      // Asks the window itself (PW_RENDERFULLCONTENT), so nothing behind or above it gets into the picture.
      using (Graphics to = Graphics.FromImage(image)) {
        IntPtr target = to.GetHdc(); PrintWindow(window, target, 2); to.ReleaseHdc(target);
      }
      image.Save(path, ImageFormat.Png);
      BitmapData data = image.LockBits(new Rectangle(0, 0, shot.Width, shot.Height), ImageLockMode.ReadOnly, PixelFormat.Format32bppRgb);
      int[] line = new int[shot.Width];
      Dictionary<int, int> count = new Dictionary<int, int>(); int most = 0;
      for (int y = 0; y < shot.Height; y++) {
        Marshal.Copy(new IntPtr(data.Scan0.ToInt64() + (long)y * data.Stride), line, 0, shot.Width);
        foreach (int one in line) {
          int color = one & 0xffffff, old; count.TryGetValue(color, out old); count[color] = old + 1;
          if (old + 1 > most) most = old + 1;
        }
      }
      image.UnlockBits(data);
      shot.Color = count.Count; shot.Share = Math.Round((double)most / shot.Width / shot.Height, 4);
    }
    return shot;
  }
}
'@

$start = New-Object System.Diagnostics.ProcessStartInfo $Program
$start.UseShellExecute = $false
$app = [System.Diagnostics.Process]::Start($start)
$shot = New-Object Shot
$title = ''
$exit = $null
try {
  $end = (Get-Date).AddSeconds(40)
  do {
    Start-Sleep -Milliseconds 250
    $app.Refresh()
  } while (-not $app.HasExited -and $app.MainWindowHandle -eq [IntPtr]::Zero -and (Get-Date) -lt $end)
  if (-not $app.HasExited -and $app.MainWindowHandle -ne [IntPtr]::Zero) {
    # The helper starts, answers and the window draws it.
    Start-Sleep -Seconds 10
    $app.Refresh()
    if (-not $app.HasExited) {
      $title = $app.MainWindowTitle
      $shot = [Camera]::Take($app.MainWindowHandle, $Picture)
    }
  }
  $alive = -not $app.HasExited
  if ($alive) {
    [void]$app.CloseMainWindow()
    [void]$app.WaitForExit(15000)
  }
  if ($app.HasExited) { $exit = $app.ExitCode }
} finally {
  if (-not $app.HasExited) { $app.Kill() }
}

# The end of its input ends the helper.
$helper = Join-Path (Split-Path -Parent $Program) 'find3r-service.exe'
$end = (Get-Date).AddSeconds(15)
do {
  $left = @(Get-Process -Name 'find3r-service' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $helper })
  if ($left.Count -gt 0) { Start-Sleep -Milliseconds 500 }
} while ($left.Count -gt 0 -and (Get-Date) -lt $end)
$left | Stop-Process -Force -ErrorAction SilentlyContinue

$seen = [ordered]@{
  title = $title; width = $shot.Width; height = $shot.Height; color = $shot.Color; share = $shot.Share
  alive = $alive; exit = $exit; left = $left.Count
}
[System.IO.File]::WriteAllText($Report, ($seen | ConvertTo-Json))
