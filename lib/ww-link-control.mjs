export const WINDOWS_FILE_SERVICE_TASK_NAME = "WorkWire Serve";

export function buildWindowsFileServiceStopArgv() {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$task = Get-ScheduledTask -TaskName '${WINDOWS_FILE_SERVICE_TASK_NAME}' -ErrorAction SilentlyContinue`,
    "if ($null -eq $task) { throw 'WorkWire Serve scheduled task is missing.' }",
    "Disable-ScheduledTask -TaskName 'WorkWire Serve' -ErrorAction Stop | Out-Null",
    "if ([string]$task.State -eq 'Running') { Stop-ScheduledTask -TaskName 'WorkWire Serve' -ErrorAction Stop }",
    "'DISABLED_AND_STOPPED'",
  ].join("; ");

  return [
    "powershell.exe",
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    script,
  ];
}

export function buildWindowsFileServiceStartArgv() {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$task = Get-ScheduledTask -TaskName '${WINDOWS_FILE_SERVICE_TASK_NAME}' -ErrorAction SilentlyContinue`,
    "if ($null -eq $task) { throw 'WorkWire Serve scheduled task is missing.' }",
    "Enable-ScheduledTask -TaskName 'WorkWire Serve' -ErrorAction Stop | Out-Null",
    "if ([string]$task.State -ne 'Running') { Start-ScheduledTask -TaskName 'WorkWire Serve' -ErrorAction Stop }",
    "'ENABLED_AND_STARTED'",
  ].join("; ");

  return [
    "powershell.exe",
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    script,
  ];
}

function normalize(value) {
  return String(value || "").trim().toLowerCase();
}

function agentAddresses(agent = {}) {
  return Array.isArray(agent.addresses)
    ? agent.addresses.map((item) => normalize(item?.address)).filter(Boolean)
    : [];
}

export function selectWindowsRecoveryAgent(agents = [], {
  peerHost = "",
  peerName = "",
} = {}) {
  const onlineWindows = (Array.isArray(agents) ? agents : []).filter((agent) => (
    normalize(agent?.state) === "online"
    && normalize(agent?.platform) === "win32"
  ));
  const host = normalize(peerHost);
  const exactHost = onlineWindows.filter((agent) => agentAddresses(agent).includes(host));
  if (exactHost.length === 1) return exactHost[0];

  const name = normalize(peerName);
  if (!name) return null;
  const named = onlineWindows.filter((agent) => (
    normalize(agent?.hostname) === name
    || normalize(agent?.name) === name
  ));
  return named.length === 1 ? named[0] : null;
}
