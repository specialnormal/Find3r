# Starts Find3r.exe, takes a picture of its window, closes it as a person would and reports what it saw as JSON.
# With -Scene, a file of steps from cmd/windows.ts, it also uses the window and takes a picture after each step.
# `bun run smoke:windows` and `bun run scene:windows` call it and judge the report. For Windows PowerShell 5.1, which
# every Windows has and whose C# compiler knows System.Drawing.
param(
  [Parameter(Mandatory = $true)][string]$Program,
  [Parameter(Mandatory = $true)][string]$Picture,
  [Parameter(Mandatory = $true)][string]$Report,
  [string]$Scene = '',
  [switch]$AfterUpdate
)
$ErrorActionPreference = 'Stop'

Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;

public class Shot { public int Width, Height, Client, Color; public double Share, Change; }
public static class Camera {
  [StructLayout(LayoutKind.Sequential)] struct Rect { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] struct Spot { public int X, Y; }
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window, out Rect rect);
  [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr window, out Rect rect);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr window, IntPtr to, uint flag);
  [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr window, ref Spot spot);
  static int[] last = new int[0];

  // `bare` saves the picture without the frame. What is counted is always the whole.
  public static Shot Take(IntPtr window, string path, bool bare) {
    SetProcessDPIAware();
    Rect rect; GetWindowRect(window, out rect);
    Shot shot = new Shot(); shot.Width = rect.Right - rect.Left; shot.Height = rect.Bottom - rect.Top;
    if (shot.Width <= 0 || shot.Height <= 0) return shot;
    Rect inner; GetClientRect(window, out inner); shot.Client = inner.Right;
    using (Bitmap image = new Bitmap(shot.Width, shot.Height, PixelFormat.Format32bppRgb)) {
      // Asks the window itself (PW_RENDERFULLCONTENT), so nothing behind or above it gets into the picture.
      using (Graphics to = Graphics.FromImage(image)) {
        IntPtr target = to.GetHdc(); PrintWindow(window, target, 2); to.ReleaseHdc(target);
      }
      if (bare) {
        Spot origin = new Spot(); ClientToScreen(window, ref origin);
        Rectangle part = new Rectangle(origin.X - rect.Left, origin.Y - rect.Top, inner.Right, inner.Bottom);
        using (Bitmap cut = image.Clone(part, PixelFormat.Format32bppRgb)) cut.Save(path, ImageFormat.Png);
      } else image.Save(path, ImageFormat.Png);
      BitmapData data = image.LockBits(new Rectangle(0, 0, shot.Width, shot.Height), ImageLockMode.ReadOnly, PixelFormat.Format32bppRgb);
      int[] line = new int[shot.Width], all = new int[shot.Width * shot.Height];
      Dictionary<int, int> count = new Dictionary<int, int>(); int most = 0, at = 0, other = 0;
      for (int y = 0; y < shot.Height; y++) {
        Marshal.Copy(new IntPtr(data.Scan0.ToInt64() + (long)y * data.Stride), line, 0, shot.Width);
        foreach (int one in line) {
          int color = one & 0xffffff, old; count.TryGetValue(color, out old); count[color] = old + 1;
          if (old + 1 > most) most = old + 1;
          if (at < last.Length && last[at] != color) other++;
          all[at++] = color;
        }
      }
      image.UnlockBits(data);
      shot.Color = count.Count; shot.Share = Math.Round((double)most / shot.Width / shot.Height, 4);
      // Pictures of two sizes cannot be compared, so they count as different.
      shot.Change = last.Length == all.Length ? Math.Round((double)other / all.Length, 4) : 1;
      last = all;
    }
    return shot;
  }
}

// Uses the window as a person does. Real input, because GPUI asks the keyboard itself whether Ctrl is held, and a posted
// message does not say so. For that the window must be in front.
public static class Hand {
  [StructLayout(LayoutKind.Sequential)] struct Rect { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] struct Point { public int X, Y; }
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window, out Rect rect);
  [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr window, out Rect rect);
  [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr window, ref Point point);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flag);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern void mouse_event(uint flag, int x, int y, uint data, IntPtr more);
  [DllImport("user32.dll")] static extern void keybd_event(byte key, byte scan, uint flag, IntPtr more);

  // Above every other window, and as wide inside its frame as asked. The pointer goes where it touches nothing of it.
  public static void Raise(IntPtr window, int width) {
    Rect outer, inner; GetWindowRect(window, out outer); GetClientRect(window, out inner);
    int frame = outer.Right - outer.Left - inner.Right;
    SetWindowPos(window, new IntPtr(-1), 20, 20, width + frame, outer.Bottom - outer.Top, 0x0040);
    SetForegroundWindow(window); SetCursorPos(0, 0);
  }
  public static void Click(IntPtr window, int x, int y) {
    Point at; at.X = x; at.Y = y; ClientToScreen(window, ref at);
    SetCursorPos(at.X, at.Y); System.Threading.Thread.Sleep(200);
    mouse_event(2, 0, 0, 0, IntPtr.Zero); mouse_event(4, 0, 0, 0, IntPtr.Zero);
    System.Threading.Thread.Sleep(200); SetCursorPos(0, 0);
  }
  public static void Press(byte[] chord) {
    foreach (byte key in chord) keybd_event(key, 0, Kind(key), IntPtr.Zero);
    Array.Reverse(chord);
    foreach (byte key in chord) keybd_event(key, 0, Kind(key) | 2, IntPtr.Zero);
  }
  // Arrows and Delete are "extended" keys. Without that they would come from the number pad.
  static uint Kind(byte key) { return key >= 0x21 && key <= 0x2e ? 1u : 0u; }
}
'@

$play = @()
if ($Scene) { $play = [System.IO.File]::ReadAllText($Scene) | ConvertFrom-Json }

$start = New-Object System.Diagnostics.ProcessStartInfo $Program
$start.UseShellExecute = $false
if ($AfterUpdate) {
  $start.Arguments = '--updated'
  $start.RedirectStandardOutput = $true
}
$app = [System.Diagnostics.Process]::Start($start)
$shot = New-Object Shot
$title = ''
$seenScene = @()
$exit = $null
try {
  if ($AfterUpdate) {
    $answer = $app.StandardOutput.ReadLineAsync()
    if (-not $answer.Wait(60000) -or $answer.Result -cne 'ready') {
      throw 'The installed window did not confirm a healthy helper.'
    }
  }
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
      $shot = [Camera]::Take($app.MainWindowHandle, $Picture, $false)
      foreach ($step in $play) {
        if ($app.HasExited) { break }
        $window = $app.MainWindowHandle
        [Hand]::Raise($window, $step.width)
        Start-Sleep -Milliseconds 700
        if ($step.click.Count -eq 2) { [Hand]::Click($window, $step.click[0], $step.click[1]) }
        foreach ($chord in $step.key) {
          [Hand]::Press([byte[]]$chord)
          Start-Sleep -Milliseconds 400
        }
        Start-Sleep -Milliseconds $step.wait
        $one = [Camera]::Take($window, (Join-Path (Split-Path -Parent $Picture) "$($step.name).png"), $step.bare)
        $seenScene += [ordered]@{
          name = $step.name; client = $one.Client; width = $one.Width; height = $one.Height
          color = $one.Color; share = $one.Share; change = $one.Change
        }
        $app.Refresh()
      }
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
  scene = $seenScene
}
[System.IO.File]::WriteAllText($Report, ($seen | ConvertTo-Json -Depth 5))
