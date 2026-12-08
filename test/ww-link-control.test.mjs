import test from "node:test";
import assert from "node:assert/strict";
import {
  buildWindowsFileServiceStartArgv,
  buildWindowsFileServiceStopArgv,
  selectWindowsRecoveryAgent,
  WINDOWS_FILE_SERVICE_TASK_NAME,
} from "../lib/ww-link-control.mjs";

test("Windows file-link stop argv disables and stops only the WorkWire Serve task", () => {
  assert.equal(WINDOWS_FILE_SERVICE_TASK_NAME, "WorkWire Serve");
  const argv = buildWindowsFileServiceStopArgv();
  assert.deepEqual(argv.slice(0, 4), ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command"]);
  assert.match(argv[4], /Disable-ScheduledTask -TaskName 'WorkWire Serve'/);
  assert.match(argv[4], /Stop-ScheduledTask -TaskName 'WorkWire Serve'/);
  assert.doesNotMatch(argv[4], /Stop-Computer|shutdown|taskkill|Get-Process/);
});

test("Windows file-link start argv re-enables and starts only the WorkWire Serve task", () => {
  const argv = buildWindowsFileServiceStartArgv();
  assert.match(argv[4], /Enable-ScheduledTask -TaskName 'WorkWire Serve'/);
  assert.match(argv[4], /Start-ScheduledTask -TaskName 'WorkWire Serve'/);
  assert.doesNotMatch(argv[4], /Stop-Computer|shutdown|taskkill|Get-Process/);
});

test("Windows recovery targeting requires one online win32 agent for the peer", () => {
  const agents = [
    {
      agentId: "wwra_linux",
      state: "online",
      platform: "linux",
      hostname: "HINOKI",
      addresses: [{ address: "192.168.8.104" }],
    },
    {
      agentId: "wwra_sakura",
      state: "online",
      platform: "win32",
      hostname: "Sakura",
      addresses: [{ address: "192.168.8.103" }],
    },
  ];

  assert.equal(
    selectWindowsRecoveryAgent(agents, { peerHost: "192.168.8.103" })?.agentId,
    "wwra_sakura",
  );
  assert.equal(
    selectWindowsRecoveryAgent(agents, { peerHost: "192.168.8.104" }),
    null,
  );
  assert.equal(
    selectWindowsRecoveryAgent(agents, { peerName: "Sakura" })?.agentId,
    "wwra_sakura",
  );
});
