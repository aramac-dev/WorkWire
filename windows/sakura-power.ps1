# Sakura's power settings: check each one, repair what differs, print one JSON line.
# Run as SYSTEM: hk-pair ps ~/WorkWire/windows/sakura-power.ps1 (hk-pair wake does it by itself).
# Why: "off" must always be a state HINOKI can wake. See docs/AGENT-OPERATIONS.md, "Power".
$ErrorActionPreference = 'Stop'
$repaired = @(); $failed = @()

# 1. Off is a full shutdown, from the power button and the Start menu: Intel AMT turns it on again. A remote wake does not fall asleep again after two minutes.
$sleepAfterRemoteWake = '7bc4a2f9-d8fc-4469-b07b-33eb785aaca0'
# Woken by agents ($dark, set by hk-pair wake) the screen is off, and whoever presses the button wants to turn the PC on:
# then it lights the display (4) instead of shutting down (3).
$button = if ($dark) { 4 } else { 3 }
$wanted = @(@('SUB_BUTTONS', 'PBUTTONACTION', $button), @('SUB_BUTTONS', 'UIBUTTON_ACTION', 2), @('SUB_SLEEP', $sleepAfterRemoteWake, 0))
$schemes = powercfg /l | Select-String '([0-9a-f]{8}-[0-9a-f-]{27})' | ForEach-Object { $_.Matches[0].Value }
foreach ($scheme in $schemes) {
  foreach ($w in $wanted) {
    $now = (powercfg /qh $scheme $w[0] $w[1] | Select-String '(AC|DC) Power Setting Index: 0x([0-9a-f]+)').Matches | ForEach-Object { [Convert]::ToInt32($_.Groups[2].Value, 16) }
    if (@($now | Where-Object { $_ -ne $w[2] }).Count) {
      powercfg /setacvalueindex $scheme $w[0] $w[1] $w[2]; powercfg /setdcvalueindex $scheme $w[0] $w[1] $w[2]
      if ($w[1] -ne 'PBUTTONACTION') { $repaired += "$($w[1]) in $scheme" }
    }
  }
}
powercfg /setactive SCHEME_CURRENT

# 2. The Start menu offers Shut down and Hibernate; a shutdown is a true one, not "fast startup".
$machine = 'HKLM:\SOFTWARE\Microsoft'
$values = @(
  @("$machine\PolicyManager\default\Start\HideShutDown", 'value', 0),
  @("$machine\Windows\CurrentVersion\Explorer\FlyoutMenuSettings", 'ShowHibernateOption', 1),
  @('HKLM:\SOFTWARE\Policies\Microsoft\Windows\Explorer', 'ShowHibernateOption', 1),
  @('HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Power', 'HiberbootEnabled', 0))
foreach ($v in $values) {
  if (-not (Test-Path $v[0])) { New-Item $v[0] -Force | Out-Null }
  if ((Get-ItemProperty $v[0]).($v[1]) -ne $v[2]) { Set-ItemProperty $v[0] $v[1] $v[2] -Type DWord; $repaired += $v[1] }
}

# 3. Firmware, through Dell Command | Configure 3.3 (4.x cannot read this BIOS). It lost wakeonlan by itself once.
$cctk = 'C:\Program Files (x86)\Dell\Command Configure\X86_64\cctk.exe'
if (Test-Path $cctk) {
  Set-Location (Split-Path $cctk)
  foreach ($b in @(@('wakeonlan', 'enable'), @('acpower', 'on'), @('deepsleepctrl', 'disable'))) {
    if ("$(& $cctk "--$($b[0])")".Trim() -ne "$($b[0])=$($b[1])") {
      if ("$(& $cctk "--$($b[0])=$($b[1])")".Trim() -eq "$($b[0])=$($b[1])") { $repaired += "BIOS $($b[0])" } else { $failed += "BIOS $($b[0])" }
    }
  }
} else { $failed += 'Dell Command | Configure 3.3 is not installed' }

# 4. The network card may wake the machine.
if (-not (powercfg /devicequery wake_armed | Select-String '82579LM')) {
  powercfg /deviceenablewake 'Intel(R) 82579LM Gigabit Network Connection'; $repaired += 'network card wake'
}
# 5. What the display does now, as Windows tells every program that asks (0 off, 1 on, 2 dimmed).
Add-Type @'
using System; using System.Runtime.InteropServices; using System.Threading;
public static class Display {
  delegate uint Callback(IntPtr context, uint type, IntPtr setting);
  [StructLayout(LayoutKind.Sequential)] struct Subscribe { public Callback callback; public IntPtr context; }
  [DllImport("powrprof.dll")] static extern uint PowerSettingRegisterNotification(ref Guid setting, uint flags, ref Subscribe to, out IntPtr handle);
  [DllImport("powrprof.dll")] static extern uint PowerSettingUnregisterNotification(IntPtr handle);
  public static string State() {
    int state = -1; var told = new ManualResetEvent(false); IntPtr handle;
    // POWERBROADCAST_SETTING: a GUID, the length, then the value.
    var to = new Subscribe { callback = (c, t, p) => { state = Marshal.ReadInt32(p, 20); told.Set(); return 0; } };
    var id = new Guid("6fe69556-704a-47a0-8f24-c28d936fda47");
    if (PowerSettingRegisterNotification(ref id, 2, ref to, out handle) != 0) return "unknown";
    told.WaitOne(3000); PowerSettingUnregisterNotification(handle); GC.KeepAlive(to);
    return state == 0 ? "off" : state == 1 ? "on" : state == 2 ? "dimmed" : "unknown";
  }
}
'@
'power=' + (@{ display = [Display]::State(); ok = -not $failed.Count; repaired = @($repaired); failed = @($failed) } | ConvertTo-Json -Compress)
