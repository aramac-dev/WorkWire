import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import {
  buildPeerLaunchSuppression,
  buildWwLaunchIntent,
  parseWwDesktopFlags,
  peerLaunchSuppressionMatches,
} from "../lib/ww-launch-intent.mjs";

test("ww launch intent parser keeps only desktop flags", () => {
  const flags = parseWwDesktopFlags([
    "/usr/bin/node",
    "/tmp/WorkWire/desktop/ww-main.cjs",
    "--service-host",
    "127.0.0.1",
    "--service-port",
    "4851",
    "--service-token",
    "local-token",
    "--peer",
    "fileserver:5120",
    "--remote-path",
    "/srv/archive",
    "--hidden",
  ]);

  assert.deepEqual(flags, {
    "service-host": "127.0.0.1",
    "service-port": "4851",
    "service-token": "local-token",
    peer: "fileserver:5120",
    "remote-path": "/srv/archive",
    hidden: true,
  });
});

test("ww launch intent captures peer relink state", () => {
  const intent = buildWwLaunchIntent({
    "service-host": "127.0.0.1",
    "service-port": "4851",
    "service-token": "local-token",
    peer: "fileserver:5120",
    "peer-machine-id": "peer-machine",
    token: "peer-token",
    name: "Fileserver",
    local: "/srv/local/projects",
    "remote-path": "/srv/remote/archive",
    hidden: true,
    "skip-peer-launch": true,
  });

  assert.deepEqual(intent, {
    showHidden: true,
    skipPeerLaunch: true,
    localPath: "/srv/local/projects",
    remotePath: "/srv/remote/archive",
    service: {
      host: "127.0.0.1",
      port: 4851,
      token: "local-token",
    },
    peer: {
      host: "fileserver",
      port: 5120,
      machineId: "peer-machine",
      token: "peer-token",
      label: "Fileserver",
    },
  });
});

test("ww peer launch suppression only arms for skip-peer-launch handoffs", () => {
  assert.equal(buildPeerLaunchSuppression(buildWwLaunchIntent({})), null);

  assert.deepEqual(
    buildPeerLaunchSuppression(buildWwLaunchIntent({
      peer: "192.168.1.24:4851",
      "peer-machine-id": "peer-machine",
      token: "peer-token",
      "skip-peer-launch": true,
    })),
    {
      host: "192.168.1.24",
      port: 4851,
      token: "peer-token",
    },
  );
});

test("ww peer launch suppression matches the intended peer only", () => {
  const suppression = {
    host: "192.168.1.24",
    port: 4851,
    token: "peer-token",
  };

  assert.equal(peerLaunchSuppressionMatches(suppression, {
    host: "192.168.1.24",
    port: 4851,
    token: "peer-token",
  }), true);
  assert.equal(peerLaunchSuppressionMatches(suppression, {
    host: "192.168.1.24",
    port: 4851,
    token: "other-token",
  }), false);
  assert.equal(peerLaunchSuppressionMatches(suppression, {
    host: "192.168.1.25",
    port: 4851,
    token: "peer-token",
  }), false);
  assert.equal(peerLaunchSuppressionMatches({
    host: "192.168.1.24",
    port: 4851,
    token: "",
  }, {
    host: "192.168.1.24",
    port: 4851,
    token: "other-token",
  }), true);
});

test("a desk launched by the other PC's handoff stays in the tray; local launches reveal it", async () => {
  const { wwLaunchRevealsDesk } = await import("../lib/ww-launch-intent.mjs");
  const peerHandoff = [
    "C:\\Users\\Sakura\\AppData\\Local\\WorkWire\\app\\WorkWire.exe",
    "--service-host", "127.0.0.1", "--service-port", "4851",
    "--skip-peer-launch",
    "--local", "C:\\Users\\Sakura\\WorkWire\\Portal",
    "--peer", "192.168.8.104:4851",
  ];
  const peerIntent = buildWwLaunchIntent(parseWwDesktopFlags(peerHandoff));
  assert.equal(wwLaunchRevealsDesk(peerIntent), false);
  assert.equal(peerIntent.service.host, "127.0.0.1");
  assert.equal(wwLaunchRevealsDesk(buildWwLaunchIntent(parseWwDesktopFlags(["C:\\WorkWire.exe"]))), true);
  assert.equal(wwLaunchRevealsDesk(buildWwLaunchIntent(parseWwDesktopFlags(["C:\\WorkWire.exe", "--local", "C:\\p"]))), true);
  assert.equal(wwLaunchRevealsDesk({}), true);
});

test("desk window reveal is gated on local intent and peer link requests never raise it", async () => {
  const main = await fs.readFile(new URL("../desktop/ww-main.mjs", import.meta.url), "utf8");
  const peerHandler = main.slice(
    main.indexOf("async function handlePeerDesktopLaunchRequest("),
    main.indexOf("function joinPaneChildPath("),
  );
  assert.ok(peerHandler.length > 0);
  assert.doesNotMatch(peerHandler, /focusMainWindow\(|\.show\(\)|\.focus\(\)/u);
  // The packaged first flag (`WorkWire.exe --service-host ...`) must survive.
  assert.doesNotMatch(main, /parseWwDesktopFlags\(process\.argv\.slice\(2\)\)/u);
  assert.match(main, /const startupIntent = buildWwLaunchIntent\(parseWwDesktopFlags\(\)\);/u);
  assert.match(main, /createWindow\(\{ reveal: wwLaunchRevealsDesk\(buildWwLaunchIntent\(parseWwDesktopFlags\(\)\)\) \}\);/u);
  const secondInstance = main.slice(main.indexOf('app.on("second-instance"'), main.indexOf('app.on("activate"'));
  assert.match(secondInstance, /const reveal = wwLaunchRevealsDesk\(buildWwLaunchIntent\(parseWwDesktopFlags\(commandLine\)\)\);/u);
  assert.match(secondInstance, /createWindow\(\{ reveal \}\);\s*if \(reveal\) \{\s*focusMainWindow\(\);/u);
  const createWindowSource = main.slice(main.indexOf("function createWindow("), main.indexOf("function hideMainWindowToTray("));
  assert.match(createWindowSource, /if \(!reveal\) \{[^}]*return;\s*\}/u);
});

test("ww serve beacon updates cannot poison later updates with one old failure", async () => {
  const source = await fs.readFile(new URL("../ww.mjs", import.meta.url), "utf8");
  // A rejected tail made every later beacon re-report the same EPERM forever.
  assert.doesNotMatch(source, /peerUpdatePromise = peerUpdatePromise\.then\(/u);
  assert.match(source, /peerUpdatePromise = update\.catch\(\(\) => \{\}\);\n\s+return update;/u);
  // A peer already on record must not take the config lock on every beacon.
  assert.match(source, /a peer already on record needs no\n\s+\/\/ config lock/u);
});
