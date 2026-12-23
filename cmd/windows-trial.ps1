# TRIAL, deleted after it. What only Windows itself can answer, without any code of ours: `access` reads the lists that
# cmd/windows-trial.bun.ts set, `screen` asks for a larger desktop, `window` photographs a program's window.
# For Windows PowerShell 5.1, whose C# compiler knows System.Drawing.
param(
  [Parameter(Mandatory = $true)][ValidateSet('access', 'screen', 'window', 'close')][string]$Mode,
  [string]$Folder = '',
  [int]$Id = 0,
  [string]$Name = 'window',
  [int]$Wait = 40
)
$ErrorActionPreference = 'Stop'

function Say([bool]$Good, [string]$What, [string]$Detail) {
  $word = if ($Good) { 'PASS' } else { 'FAIL' }
  [Console]::Out.WriteLine("$word ${What}: $Detail")
}

if ($Mode -eq 'access') {
  try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }
  $told = [IO.File]::ReadAllText((Join-Path $Folder 'access.json')) | ConvertFrom-Json
  $system = 'S-1-5-18'
  $kind = [System.Security.Principal.SecurityIdentifier]
  $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  Say ($me -eq $told.sid) 'P5b-getacl-user' 'Windows and bun:ffi name the same user'
  foreach ($one in $told.seen) {
    $what = 'P5b-getacl-' + $one.path.Substring($Folder.Length + 1).Replace('\', '/')
    try {
      $list = Get-Acl -LiteralPath $one.path
      $rule = @($list.GetAccessRules($true, $true, $kind))
      $who = @($rule | ForEach-Object { $_.IdentityReference.Value } | Sort-Object -Unique)
      $full = @($rule | Where-Object { $_.AccessControlType -ne 'Allow' -or $_.FileSystemRights -ne 'FullControl' }).Count -eq 0
      $other = @($who | Where-Object { $_ -ne $me -and $_ -ne $system })
      $alone = $full -and $other.Count -eq 0 -and $who -contains $me -and $who -contains $system
      $inherited = @($rule | Where-Object { -not $_.IsInherited }).Count -eq 0
      $guarded = $list.AreAccessRulesProtected
      $good = switch ($one.expect) {
        'closed' { $alone -and $guarded -and -not $inherited }
        'inherited' { $alone -and $inherited }
        'open' { -not $alone }
      }
      $owner = $list.GetOwner($kind).Value
      $by = if ($owner -eq $me) { 'the user' } else { $owner }
      Say $good $what "expected $($one.expect); only user and system $alone, protected $guarded, inherited $inherited, others [$($other -join ', ')], owner $by"
    } catch {
      Say $false $what $_.Exception.Message
    }
  }
  try {
    $marked = @(Get-ChildItem -LiteralPath $Folder -Filter 'zone*.txt')[0]
    $text = (Get-Content -LiteralPath $marked.FullName -Stream Zone.Identifier) -join ' '
    Say ($text -eq '[ZoneTransfer] ZoneId=3') 'P5c-powershell' "Get-Content -Stream Zone.Identifier gives $text"
  } catch {
    Say $false 'P5c-powershell' $_.Exception.Message
  }
  exit 0
}

Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;

public class Shot {
  public string Path; public int Width; public int Height; public int Color; public double Top; public string Error;
}
public class Seen {
  public long Handle; public uint Process; public string Title; public string Class; public int Left, Top, Right, Bottom;
}
public static class Trial {
  [StructLayout(LayoutKind.Sequential)] struct Rect { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct Mode {
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string Device;
    public ushort Spec, Driver, Size, Extra; public uint Fields;
    public int X, Y; public uint Orientation, FixedOutput;
    public short Color, Duplex, YResolution, Option, Collate;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string Form;
    public ushort LogPixels; public uint Bits, Width, Height, Flags, Frequency;
    public uint IcmMethod, IcmIntent, Media, Dither, Reserved1, Reserved2, PanningWidth, PanningHeight;
  }
  delegate bool Each(IntPtr window, IntPtr more);
  [DllImport("user32.dll")] static extern bool EnumWindows(Each each, IntPtr more);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window, out Rect rect);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int room);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder text, int room);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr window, IntPtr to, uint flag);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flag);
  [DllImport("user32.dll")] static extern void keybd_event(byte key, byte scan, uint flag, IntPtr more);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr window, uint message, IntPtr first, IntPtr second);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int ChangeDisplaySettingsW(ref Mode mode, uint flag);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool EnumDisplaySettingsW(string device, int index, ref Mode mode);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool SystemParametersInfoW(uint action, uint number, string text, uint flag);
  [DllImport("user32.dll")] static extern bool SetSysColors(int count, int[] index, int[] color);

  // An unpainted window lets the desktop shine through. A plain desktop keeps that from looking like a picture.
  public static void Plain() { SystemParametersInfoW(20, 0, "", 3); SetSysColors(1, new int[] { 1 }, new int[] { 0x804000 }); }
  public static void Aware() { SetProcessDPIAware(); }
  public static string Screen() { return GetSystemMetrics(0) + "x" + GetSystemMetrics(1); }
  public static int Resize(uint width, uint height) {
    Mode mode = new Mode(); mode.Size = (ushort)Marshal.SizeOf(typeof(Mode));
    if (!EnumDisplaySettingsW(null, -1, ref mode)) return -100;
    mode.Width = width; mode.Height = height; mode.Fields = 0x80000 | 0x100000;
    return ChangeDisplaySettingsW(ref mode, 0);
  }
  public static List<Seen> Visible() {
    List<Seen> list = new List<Seen>();
    EnumWindows(delegate (IntPtr window, IntPtr more) {
      if (!IsWindowVisible(window)) return true;
      Seen one = new Seen(); one.Handle = window.ToInt64();
      GetWindowThreadProcessId(window, out one.Process);
      StringBuilder text = new StringBuilder(256);
      GetWindowText(window, text, 256); one.Title = text.ToString();
      text.Clear(); GetClassName(window, text, 256); one.Class = text.ToString();
      Rect rect; GetWindowRect(window, out rect);
      one.Left = rect.Left; one.Top = rect.Top; one.Right = rect.Right; one.Bottom = rect.Bottom;
      list.Add(one); return true;
    }, IntPtr.Zero);
    return list;
  }
  public static bool Raise(long window) {
    IntPtr handle = new IntPtr(window);
    // Topmost, unmoved, at its size and shown.
    SetWindowPos(handle, new IntPtr(-1), 20, 20, 0, 0, 0x0001 | 0x0040);
    SetForegroundWindow(handle);
    return GetForegroundWindow() == handle;
  }
  public static void Key(byte key) {
    keybd_event(key, 0, 1, IntPtr.Zero); keybd_event(key, 0, 1 | 2, IntPtr.Zero);
  }
  public static void Close(long window) { PostMessage(new IntPtr(window), 0x0010, IntPtr.Zero, IntPtr.Zero); }

  static int[] Pixel(Bitmap image) {
    BitmapData data = image.LockBits(new Rectangle(0, 0, image.Width, image.Height), ImageLockMode.ReadOnly, PixelFormat.Format32bppRgb);
    int[] all = new int[image.Width * image.Height];
    for (int y = 0; y < image.Height; y++) Marshal.Copy(new IntPtr(data.Scan0.ToInt64() + (long)y * data.Stride), all, y * image.Width, image.Width);
    image.UnlockBits(data);
    for (int at = 0; at < all.Length; at++) all[at] &= 0xffffff;
    return all;
  }
  static Shot Keep(Bitmap image, string path) {
    Dictionary<int, int> count = new Dictionary<int, int>();
    int most = 0; int[] all = Pixel(image);
    foreach (int color in all) { int old; count.TryGetValue(color, out old); count[color] = old + 1; if (old + 1 > most) most = old + 1; }
    image.Save(path, ImageFormat.Png);
    Shot shot = new Shot(); shot.Path = path; shot.Width = image.Width; shot.Height = image.Height;
    shot.Color = count.Count; shot.Top = Math.Round((double)most / all.Length, 4); return shot;
  }
  static Shot Failed(string path, string error) { Shot shot = new Shot(); shot.Path = path; shot.Error = error; return shot; }
  public static Shot Print(long window, string path) {
    try {
      Rect rect; GetWindowRect(new IntPtr(window), out rect);
      using (Bitmap image = new Bitmap(rect.Right - rect.Left, rect.Bottom - rect.Top, PixelFormat.Format32bppRgb)) {
        bool drawn;
        using (Graphics to = Graphics.FromImage(image)) {
          IntPtr target = to.GetHdc(); drawn = PrintWindow(new IntPtr(window), target, 2); to.ReleaseHdc(target);
        }
        Shot shot = Keep(image, path); if (!drawn) shot.Error = "PrintWindow said no"; return shot;
      }
    } catch (Exception error) { return Failed(path, error.Message); }
  }
  // Of the whole screen when no window is named.
  public static Shot Copy(long window, string path) {
    try {
      Rect rect = new Rect(); rect.Right = GetSystemMetrics(0); rect.Bottom = GetSystemMetrics(1);
      if (window != 0) {
        Rect own; GetWindowRect(new IntPtr(window), out own);
        // Without the frame, which shows a little of what is behind.
        rect.Left = Math.Max(0, own.Left + 12); rect.Top = Math.Max(0, own.Top + 12);
        rect.Right = Math.Min(rect.Right, own.Right - 12); rect.Bottom = Math.Min(rect.Bottom, own.Bottom - 12);
      }
      using (Bitmap image = new Bitmap(rect.Right - rect.Left, rect.Bottom - rect.Top, PixelFormat.Format32bppRgb)) {
        using (Graphics to = Graphics.FromImage(image)) to.CopyFromScreen(rect.Left, rect.Top, 0, 0, image.Size);
        return Keep(image, path);
      }
    } catch (Exception error) { return Failed(path, error.Message); }
  }
  public static double Changed(string first, string second) {
    using (Bitmap one = new Bitmap(first)) using (Bitmap two = new Bitmap(second)) {
      if (one.Size != two.Size) return 1;
      int[] left = Pixel(one), right = Pixel(two); int count = 0;
      for (int at = 0; at < left.Length; at++) if (left[at] != right[at]) count++;
      return Math.Round((double)count / left.Length, 5);
    }
  }
}
'@
[Trial]::Aware()

if ($Mode -eq 'screen') {
  $before = [Trial]::Screen()
  $code = [Trial]::Resize(1920, 1080)
  [Trial]::Plain()
  try { (New-Object -ComObject Shell.Application).MinimizeAll() } catch { }
  Start-Sleep -Seconds 2
  Say $true 'P6-screen' "was $before, asked for 1920x1080 (code $code), is $([Trial]::Screen()); session $([Diagnostics.Process]::GetCurrentProcess().SessionId), interactive $([Environment]::UserInteractive)"
  exit 0
}

$end = (Get-Date).AddSeconds($Wait)
$own = $null
while ($null -eq $own -and (Get-Date) -lt $end -and (Get-Process -Id $Id -ErrorAction SilentlyContinue)) {
  $own = [Trial]::Visible() | Where-Object { $_.Process -eq $Id -and ($_.Right - $_.Left) -gt 200 } | Select-Object -First 1
  if ($null -eq $own) { Start-Sleep -Milliseconds 200 }
}
if ($Mode -eq 'close') {
  if ($null -ne $own) { [Trial]::Close($own.Handle) }
  exit 0
}

$result = [ordered]@{ window = $own; screen = [Trial]::Screen() }
if ($null -ne $own) {
  # The helper answers and the rows arrive meanwhile.
  Start-Sleep -Seconds 4
  $at = { param($what) Join-Path $Folder "$Name-$what.png" }
  $result.front = [Trial]::Raise($own.Handle)
  Start-Sleep -Seconds 1
  $result.print = [Trial]::Print($own.Handle, (& $at 'print'))
  $result.crop = [Trial]::Copy($own.Handle, (& $at 'crop'))
  # Real keys: Down three times.
  1..3 | ForEach-Object { [Trial]::Key(0x28); Start-Sleep -Milliseconds 150 }
  Start-Sleep -Seconds 1
  $result.key = [Trial]::Copy($own.Handle, (& $at 'key'))
  if (-not $result.crop.Error -and -not $result.key.Error) {
    $result.changed = [Trial]::Changed($result.crop.Path, $result.key.Path)
  }
}
$result.whole = [Trial]::Copy(0, (Join-Path $Folder "$Name-screen.png"))
$result.visible = @([Trial]::Visible() | Where-Object { $_.Title -ne '' } | ForEach-Object { "$($_.Class): $($_.Title)" })
$module = @()
try { $module = @((Get-Process -Id $Id).Modules | ForEach-Object { $_.ModuleName.ToLower() }) } catch { }
$result.module = @($module | Where-Object { $_ -match '^(d3d|dxgi|dcomp|dwrite|warp|vcruntime|msvcp|nv|ig|ati|amd|vm|hyper)' })
[IO.File]::WriteAllText((Join-Path $Folder "$Name.json"), ($result | ConvertTo-Json -Depth 5))
