# Minutes since the last key or mouse movement on Sakura: idle=[N], or idle=[nobody] when no one is signed in.
# Run as SYSTEM. Only a process in the user's session can ask Windows for this; `quser` shows a wrong idle time
# for the console session ("none" for good after a cold start, days after others).
$ErrorActionPreference = 'Stop'
$user = (Get-CimInstance Win32_ComputerSystem).UserName
if (-not $user) { 'idle=[nobody]'; return }
$task = 'WorkWire Idle Time'; $file = "$env:ProgramData\WorkWire\idle.txt"
$ask = @"
Add-Type 'using System;using System.Runtime.InteropServices;public class I{public struct L{public uint s;public uint t;}[DllImport("user32.dll")]public static extern bool GetLastInputInfo(ref L l);public static uint Ms(){L l=new L();l.s=8;if(!GetLastInputInfo(ref l))throw new Exception();return unchecked((uint)Environment.TickCount-l.t);}}'
[Math]::Floor([I]::Ms()/60000) | Set-Content '$file'
"@
Remove-Item $file -ErrorAction SilentlyContinue
$action = New-ScheduledTaskAction -Execute powershell.exe -Argument "-NoProfile -WindowStyle Hidden -EncodedCommand $([Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($ask)))"
Register-ScheduledTask $task -Action $action -Principal (New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive) -Force | Out-Null
try {
  Start-ScheduledTask $task
  for ($i = 0; $i -lt 60 -and -not (Test-Path $file); $i++) { Start-Sleep -Milliseconds 250 }
  Start-Sleep -Milliseconds 250
  "idle=[$((Get-Content $file -ErrorAction SilentlyContinue | Select-Object -First 1))]"
} finally {
  Unregister-ScheduledTask $task -Confirm:$false
  Remove-Item $file -ErrorAction SilentlyContinue
}
