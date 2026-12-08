import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import process from "node:process";
import { JSDOM } from "jsdom";
import { classifyWwServiceLine, createWwServiceSupervisor } from "../lib/ww-service-supervisor.mjs";
import { resolvePackagedWwRuntimeMode } from "../desktop/ww-runtime.mjs";
import { buildDefaultWwConfig } from "../lib/ww-config-store.mjs";
import { runServeCommand } from "../ww.mjs";

async function waitFor(predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition.");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function nodeChild(source) {
  return { command: process.execPath, args: ["--input-type=module", "-e", source] };
}

test("service supervisor relays split lines and restarts an exited child with backoff", async () => {
  const lines = [];
  const states = [];
  const child = nodeChild(`
    process.stdout.write("par");
    setTimeout(() => { process.stdout.write("tial\\nsecond\\n"); process.stderr.write("warned\\n"); process.exit(3); }, 20);
  `);
  const supervisor = createWwServiceSupervisor({
    ...child,
    onLine: (line) => lines.push(line),
    onState: (snapshot) => states.push(snapshot.state),
    minRestartDelayMs: 20,
  });
  supervisor.start();
  try {
    await waitFor(() => supervisor.getState().restarts >= 1 && lines.length >= 6);
    assert.deepEqual(lines.slice(0, 3).map(({ stream, text }) => `${stream}:${text}`).sort(), [
      "stderr:warned",
      "stdout:partial",
      "stdout:second",
    ]);
    assert.equal(supervisor.getState().lastExit.code, 3);
    assert.ok(states.includes("restarting"));
  } finally {
    await supervisor.stop();
  }
  assert.equal(supervisor.getState().state, "stopped");
});

test("service supervisor stops gracefully by closing stdin and never restarts after stop", async () => {
  const lines = [];
  const supervisor = createWwServiceSupervisor({
    ...nodeChild(`
      if (process.env.WW_SERVICE_EXIT_WITH_STDIN !== "1") process.exit(9);
      console.log("ready");
      process.stdin.on("end", () => { console.log("graceful"); process.exit(0); });
      process.stdin.resume();
    `),
    onLine: (line) => lines.push(line.text),
    minRestartDelayMs: 20,
    stopGraceMs: 5_000,
  });
  supervisor.start();
  await waitFor(() => lines.includes("ready"));
  await supervisor.stop();
  assert.deepEqual(lines, ["ready", "graceful"]);
  assert.equal(supervisor.getState().lastExit.code, 0);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(supervisor.getState().state, "stopped");
  assert.equal(supervisor.getState().restarts, 0);
});

test("service supervisor force-stops a child that ignores the stdin request", async () => {
  const lines = [];
  const supervisor = createWwServiceSupervisor({
    ...nodeChild(`console.log("stubborn"); process.stdin.resume(); setInterval(() => {}, 1000);`),
    onLine: (line) => lines.push(line.text),
    stopGraceMs: 100,
  });
  supervisor.start();
  await waitFor(() => lines.includes("stubborn"));
  await supervisor.stop();
  assert.equal(supervisor.getState().state, "stopped");
});

test("service console classifies standby as a warning and keeps terminal tones", () => {
  assert.equal(classifyWwServiceLine("WorkWire service port 4851 is held by this machine's own WorkWire service; standing by to take it over when it is released.").tone, "warn");
  assert.equal(classifyWwServiceLine("WorkWire service ready for Sakura").tone, "ok");
  assert.equal(classifyWwServiceLine("Recovery controller unavailable: refused").tone, "error");
  assert.equal(classifyWwServiceLine("Portal: C:\\Users\\Sakura\\WorkWire").tone, "info");
});

test("packaged runtime routes service-console to the tray host with its flags", () => {
  const mode = resolvePackagedWwRuntimeMode([
    "service-console",
    "--node",
    "C:\\ProgramData\\WorkWire\\recovery-agent\\node.exe",
    "--entry",
    "C:\\Users\\Sakura\\WorkWire\\ww.mjs",
    "--show",
  ]);
  assert.equal(mode.kind, "service-console");
  assert.equal(mode.parsed.flags.node, "C:\\ProgramData\\WorkWire\\recovery-agent\\node.exe");
  assert.equal(mode.parsed.flags.entry, "C:\\Users\\Sakura\\WorkWire\\ww.mjs");
  assert.equal(mode.parsed.flags.show, true);
  assert.equal(resolvePackagedWwRuntimeMode([]).kind, "desktop");
});

function fakeServeHarness() {
  const listeners = new Map();
  const harness = {
    exitCode: null,
    serviceStopped: 0,
    started: false,
    stdin: {
      once(event, listener) { listeners.set(event, listener); },
      resume() {},
      emit(event) { listeners.get(event)?.(); },
    },
  };
  harness.options = {
    stdout: { write() {} },
    stderr: { write() {} },
    keepAlive: true,
    loadWwConfigImpl: async () => buildDefaultWwConfig({ homeDir: "/tmp/ww-home", hostName: "sakura" }),
    createWwServiceImpl() {
      return {
        async start() {
          harness.started = true;
          return { name: "Sakura", port: 4851, rootPath: "/srv/WorkWire", urls: ["http://127.0.0.1:4851"], versions: { protocol: 1, app: "0.1.0" } };
        },
        async stop() { harness.serviceStopped += 1; },
      };
    },
    createWwLanBeaconImpl: () => ({ async start() {}, async stop() {} }),
    createWwMirrorImpl: () => ({ start() {}, async stop() {} }),
    createWwReleaseActivatorImpl: () => ({ start() {}, stop() {} }),
    processImpl: {
      env: { WW_SERVICE_EXIT_WITH_STDIN: "1" },
      stdin: harness.stdin,
      exit(code) { harness.exitCode = code; },
      once() {},
      exitCode: 0,
    },
  };
  return harness;
}

test("ww serve shuts down cleanly when its supervising host closes stdin", async () => {
  const harness = fakeServeHarness();
  void runServeCommand(harness.options);
  await waitFor(() => harness.started);
  await new Promise((resolve) => setTimeout(resolve, 20));
  harness.stdin.emit("end");
  await waitFor(() => harness.exitCode !== null);
  assert.equal(harness.exitCode, 0);
  assert.equal(harness.serviceStopped, 1);
});

test("ww serve ignores stdin ownership unless a host requests it", async () => {
  const harness = fakeServeHarness();
  harness.options.processImpl.env = {};
  void runServeCommand(harness.options);
  await waitFor(() => harness.started);
  harness.stdin.emit("end");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(harness.exitCode, null);
});

async function loadPanel(bridge) {
  const [html, script] = await Promise.all([
    fs.readFile(new URL("../desktop/ww/service-console.html", import.meta.url), "utf8"),
    fs.readFile(new URL("../desktop/ww/service-console.js", import.meta.url), "utf8"),
  ]);
  const dom = new JSDOM(html, { runScripts: "outside-only", pretendToBeVisual: true });
  dom.window.wwServiceConsole = bridge;
  dom.window.eval(script);
  return dom;
}

test("service console panel uses the ARAMAC six-dot spinner, strict CSP, and no always-on-top window", async () => {
  const [html, script, host] = await Promise.all([
    fs.readFile(new URL("../desktop/ww/service-console.html", import.meta.url), "utf8"),
    fs.readFile(new URL("../desktop/ww/service-console.js", import.meta.url), "utf8"),
    fs.readFile(new URL("../desktop/ww-service-console.mjs", import.meta.url), "utf8"),
  ]);
  assert.match(script, /\["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"\]/u);
  assert.match(script, /SPINNER_INTERVAL_MS = 100/);
  assert.match(html, /default-src 'none'; script-src 'self'/);
  assert.match(host, /alwaysOnTop: false/);
  assert.match(host, /width: 432/);
  assert.match(host, /new Tray\(/);
  assert.match(host, /requestSingleInstanceLock\(\)/);
  assert.match(host, /contextIsolation: true/);
  assert.match(host, /sandbox: true/);
});

test("service console panel renders identity, collapses repeats, and reports standby", async () => {
  let push = null;
  let resolveState = null;
  const dom = await loadPanel({
    onUpdate(callback) { push = callback; return () => {}; },
    getState: () => new Promise((resolve) => { resolveState = resolve; }),
  });
  const { document } = dom.window;
  await waitFor(() => push && resolveState);
  // A live line that races the snapshot must not be shown twice.
  push({ line: { id: 3, at: Date.now(), tone: "ok", text: "WorkWire refreshed peer route for HINOKI at 192.168.8.104:4851" } });
  resolveState({
    supervisor: { state: "running", pid: 7, startedAt: Date.now() - 65_000, restarts: 0, restartAt: 0, lastExit: null },
    service: { name: "Sakura", port: 4851, machineId: "m", version: "0.1.0+ww1.abc", transferRateBytesPerSecond: 24 * 1024 * 1024 },
    peer: { label: "HINOKI", host: "192.168.8.104", port: 4851 },
    configuredPort: 4851,
    lines: [
      { id: 1, at: Date.now(), tone: "ok", text: "WorkWire service ready for Sakura" },
      { id: 2, at: Date.now(), tone: "ok", text: "WorkWire refreshed peer route for HINOKI at 192.168.8.104:4851" },
      { id: 3, at: Date.now(), tone: "ok", text: "WorkWire refreshed peer route for HINOKI at 192.168.8.104:4851" },
    ],
  });
  await waitFor(() => document.querySelectorAll("#service-rows .row").length === 4);
  const serviceText = document.getElementById("service-rows").textContent;
  assert.match(serviceText, /Machine: Sakura · port 4851/);
  assert.match(serviceText, /Transfers: governed · 24 MiB\/s/);
  assert.match(serviceText, /Peer: HINOKI · 192\.168\.8\.104:4851/);
  let logRows = document.querySelectorAll("#log-rows .row");
  assert.equal(logRows.length, 2);
  assert.match(logRows[1].textContent, /×2/);
  // The smart counter folds a recurring line even with other lines in
  // between, moves its row to the bottom, keeps the host's running total and
  // heats up the counter.
  const eperm = "WorkWire beacon peer handler failed: EPERM: operation not permitted, rename";
  push({ line: { id: 4, key: "eperm", at: Date.now() - 60_000, firstAt: Date.now() - 60_000, count: 1, tone: "warn", text: eperm } });
  push({ line: { id: 5, at: Date.now(), tone: "info", text: "WorkWire mirror linked with 192.168.8.104:4851" } });
  push({ line: { id: 6, key: "eperm", at: Date.now(), firstAt: Date.now() - 60_000, count: 12, tone: "warn", text: eperm } });
  logRows = document.querySelectorAll("#log-rows .row");
  assert.equal(logRows.length, 4);
  assert.match(logRows[3].textContent, /EPERM/);
  assert.match(logRows[3].querySelector(".repeat").textContent, /^ ×12 · 1m 0[01]s$/u);
  assert.match(logRows[3].className, /heat-2/);
  assert.match(logRows[3].querySelector(".row-text").title, /Seen 12 times since/u);
  push({ line: { id: 7, at: Date.now(), tone: "ok", text: "WorkWire service ready for Sakura" } });
  assert.equal(document.getElementById("live-text").textContent, "Sakura standing by");
  assert.match(document.getElementById("live-meta").textContent, /· 1m 0[45]s/);

  push({ line: { id: 8, at: Date.now(), tone: "warn", text: "WorkWire service port 4851 is held by this machine's own WorkWire service; standing by to take it over when it is released." } });
  assert.equal(document.getElementById("live-text").textContent, "Waiting for port 4851");
  push({ line: { id: 9, at: Date.now(), tone: "ok", text: "WorkWire took over service port 4851 after the local WorkWire service released it." } });
  assert.equal(document.getElementById("live-text").textContent, "Sakura standing by");
  push({ supervisor: { state: "stopped", pid: 0, startedAt: 0, restarts: 0, restartAt: 0, lastExit: { code: 1 } } });
  assert.equal(document.getElementById("live-text").textContent, "File service stopped");
  assert.equal(document.getElementById("live-icon").textContent, "✖");
  dom.window.close();
});

test("service console uses its own multi-size icon, never the WorkWire desk icon", async () => {
  const { WW_SERVICE_CONSOLE_ICON, wwServiceConsoleIconCandidates } = await import("../desktop/ww-service-console-policy.mjs");
  assert.deepEqual(wwServiceConsoleIconCandidates({ platform: "win32" }), [WW_SERVICE_CONSOLE_ICON.ico, WW_SERVICE_CONSOLE_ICON.png]);
  assert.deepEqual(wwServiceConsoleIconCandidates({ platform: "linux" }), [WW_SERVICE_CONSOLE_ICON.png, WW_SERVICE_CONSOLE_ICON.ico]);
  assert.deepEqual(wwServiceConsoleIconCandidates({ platform: "win32", existsSync: (file) => file.endsWith(".png") }), [WW_SERVICE_CONSOLE_ICON.png]);
  for (const file of Object.values(WW_SERVICE_CONSOLE_ICON)) assert.match(file, /[\\/]assets[\\/]workwire-service[\\/]icon\.(ico|png)$/u);

  const [ico, png, deskIco, deskPng, host] = await Promise.all([
    fs.readFile(WW_SERVICE_CONSOLE_ICON.ico),
    fs.readFile(WW_SERVICE_CONSOLE_ICON.png),
    fs.readFile(new URL("../desktop/assets/workwire/icon.ico", import.meta.url)),
    fs.readFile(new URL("../desktop/assets/workwire/icon.png", import.meta.url)),
    fs.readFile(new URL("../desktop/ww-service-console.mjs", import.meta.url), "utf8"),
  ]);
  assert.ok(!ico.equals(deskIco) && !png.equals(deskPng));
  assert.doesNotMatch(host, /assets["\\/, ]+workwire["\\/, ]+icon/u);
  // Both trays use a real ICO directory (not a renamed PNG) carrying every
  // tray/taskbar frame Windows asks for at 100–200 % scale, 32-bit with alpha.
  for (const [name, file] of [["service", ico], ["desk", deskIco]]) {
    assert.equal(file.readUInt16LE(0), 0, name);
    assert.equal(file.readUInt16LE(2), 1, name);
    const frames = [];
    for (let index = 0; index < file.readUInt16LE(4); index += 1) {
      const entry = 6 + index * 16;
      const size = file[entry] || 256;
      assert.equal(file[entry + 1] || 256, size);
      assert.equal(file.readUInt16LE(entry + 6), 32);
      assert.ok(file.readUInt32LE(entry + 12) + file.readUInt32LE(entry + 8) <= file.length);
      frames.push(size);
    }
    for (const size of [16, 20, 24, 32, 40, 48, 256]) assert.ok(frames.includes(size), `${name} ICO frame ${size} missing`);
  }
  const deskMain = await fs.readFile(new URL("../desktop/ww-main.mjs", import.meta.url), "utf8");
  assert.match(deskMain, /new Tray\(process\.platform === "win32" \? icon\.image : icon\.image\.resize/u);
  assert.match(deskMain, /process\.platform === "win32"\n\s+\? \[path\.join\("desktop", "assets", "workwire", "icon\.ico"\)/u);
  assert.equal(png.subarray(1, 4).toString("latin1"), "PNG");
  assert.equal(png.readUInt32BE(16), 512);
  assert.equal(png.readUInt32BE(20), 512);
  assert.equal(png[25], 6, "PNG must carry an alpha channel");
});

test("service console stays hidden in the tray unless a launch explicitly asks for the panel", async () => {
  const { wwServiceConsoleWantsPanel } = await import("../desktop/ww-service-console-policy.mjs");
  const task = ["service-console", "--node", "C:\\ProgramData\\WorkWire\\recovery-agent\\node.exe", "--entry", "C:\\Users\\Sakura\\WorkWire\\ww.mjs"];
  assert.equal(wwServiceConsoleWantsPanel(task), false);
  assert.equal(wwServiceConsoleWantsPanel([]), false);
  assert.equal(wwServiceConsoleWantsPanel(undefined), false);
  assert.equal(wwServiceConsoleWantsPanel([...task, "--show"]), true);
  assert.equal(wwServiceConsoleWantsPanel([...task, "--show", "--hide"]), false);
  const host = await fs.readFile(new URL("../desktop/ww-service-console.mjs", import.meta.url), "utf8");
  // Neither the first launch, a missing tray icon, nor a relaunch may open the
  // panel on its own.
  assert.doesNotMatch(host, /\|\|\s*!tray\)\s*showPanel/u);
  assert.match(host, /if \(wwServiceConsoleWantsPanel\(argv\)\) showPanel\(\);/u);
  assert.match(host, /else if \(wwServiceConsoleWantsPanel\(secondArgv\)\) showPanel\(\);/u);
});
