import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  createWwTerminalAnimator,
  createWwTerminalFormatter,
  resolveWwTerminalMode,
  sanitiseWwTerminalText,
  visibleWwTerminalWidth,
  WW_TERMINAL_ANIMATIONS,
  WW_TERMINAL_ASTERISK_STAGES,
  WW_TERMINAL_COLORS,
  WW_TERMINAL_PALETTE,
} from "../lib/ww-terminal.mjs";

const stripAnsi = (value) => value.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");

function captureStream({ isTTY = true, columns = 80 } = {}) {
  const writes = [];
  return {
    isTTY,
    columns,
    writes,
    write(value) {
      writes.push(String(value));
    },
  };
}

test("WorkWire service console uses the ARAMAC palette, canonical identity, and machine line", () => {
  const formatter = createWwTerminalFormatter({
    stream: captureStream({ columns: 80 }),
    title: "Sakura",
    version: "1.2.3",
    env: { TERM: "xterm-256color" },
  });

  const output = formatter.format("WW service ready for Sakura");
  const plain = stripAnsi(output);
  const rows = plain.split("\n");

  assert.match(output, new RegExp(WW_TERMINAL_COLORS.coral.replace(/[\[\]]/g, "\\$&")));
  assert.match(output, /\u001b\[38;5;183m/);
  assert.match(plain, /ARAMAC - WORKWIRE - v1\.2\.3/);
  assert.match(plain, /SAKURA SERVICE CONSOLE/);
  assert.match(plain, /WW service ready for Sakura/);
  assert.equal(formatter.innerWidth, 74);
  assert.equal(rows.every((row) => visibleWwTerminalWidth(row) <= 80), true);

  const error = formatter.format("WW service failed to start");
  assert.match(error, /\u001b\[38;5;203m/);
  assert.match(error, /\u001b\[38;5;252m/);
  assert.match(output, /\u001b\[38;5;246m/);
});

test("WorkWire panels remain width-safe at 80 and 120 columns", () => {
  for (const columns of [80, 120]) {
    const formatter = createWwTerminalFormatter({
      stream: captureStream({ columns }),
      title: "HINOKI",
      version: "0.1.0",
      env: { TERM: "xterm-256color" },
    });
    const output = formatter.format("WW service listening on http://127.0.0.1:4851");
    assert.equal(formatter.innerWidth, columns - 6);
    assert.equal(stripAnsi(output).split("\n").every((row) => visibleWwTerminalWidth(row) <= columns), true);
  }
});

test("WorkWire panels stay symmetrically centered on odd terminal widths", () => {
  const formatter = createWwTerminalFormatter({
    stream: captureStream({ columns: 127 }),
    title: "HINOKI",
    version: "0.1.0",
    env: { TERM: "xterm-256color" },
  });
  const rows = stripAnsi(formatter.format("WW service ready for HINOKI")).split("\n");
  assert.equal(formatter.innerWidth, 119);
  assert.equal(rows[0].indexOf("╔"), 4);
  assert.equal(rows[0].indexOf("╗"), 122);
});

test("WorkWire panels stay symmetrically centered on even terminal widths", () => {
  const formatter = createWwTerminalFormatter({
    stream: captureStream({ columns: 120 }),
    title: "HINOKI",
    version: "0.1.0",
    env: { TERM: "xterm-256color" },
  });
  const row = stripAnsi(formatter.format("WW service ready for HINOKI")).split("\n")[0];
  assert.equal(formatter.innerWidth, 114);
  assert.equal(row.indexOf("╔"), 3);
  assert.equal(row.indexOf("╗"), 116);
});

test("animated status rows stay inside the frame and keep labels fixed across frames", () => {
  const stream = captureStream({ columns: 80 });
  const pending = [];
  const formatter = createWwTerminalFormatter({
    stream,
    env: {
      TERM: "xterm-256color",
      WW_TERMINAL_PLATFORM: "win32",
      WW_TERMINAL_STATUS_GLYPHS: "ascii",
      WW_TERMINAL_ANIMATION_GLYPHS: "ascii",
      WW_ANIMATION: "on",
    },
    setTimeoutImpl(callback) {
      pending.push(callback);
      return callback;
    },
    clearTimeoutImpl() {},
  });

  assert.equal(formatter.animate("asterisk", { label: "SAKURA standing by" }), true);
  const rows = [];
  for (let index = 0; index < 4; index += 1) {
    const rendered = stripAnsi(stream.writes.at(-1)).replace(/\r/g, "");
    rows.push(rendered);
    pending.shift()?.();
  }
  formatter.stopAnimation();

  for (const row of rows) {
    assert.equal(row.indexOf("│"), 3);
    assert.equal(row.lastIndexOf("│"), 76);
    assert.equal(row.indexOf("SAKURA standing by"), 8);
    assert.equal(visibleWwTerminalWidth(row), 77);
  }
});

test("idle standing-by uses the calm shimmer rail and never the thinker", () => {
  const stream = captureStream({ columns: 80 });
  const pending = [];
  const formatter = createWwTerminalFormatter({
    stream,
    env: {
      TERM: "xterm-256color",
      WW_TERMINAL_PLATFORM: "win32",
      WW_TERMINAL_STATUS_GLYPHS: "ascii",
      WW_TERMINAL_ANIMATION_GLYPHS: "ascii",
      WW_ANIMATION: "on",
    },
    setTimeoutImpl(callback) {
      pending.push(callback);
      return callback;
    },
    clearTimeoutImpl() {},
  });
  const idle = WW_TERMINAL_ANIMATIONS.idleShimmer;
  const thinker = WW_TERMINAL_ANIMATIONS.activeThinker;
  assert.notDeepEqual(idle.frames, thinker.frames);
  assert.equal(formatter.animate("idleShimmer", { label: "SAKURA standing by" }), true);
  const frames = [];
  for (let index = 0; index < 4; index += 1) {
    frames.push(stripAnsi(stream.writes.at(-1)).replace(/\r/g, ""));
    pending.shift()?.();
  }
  formatter.stopAnimation();
  assert.notEqual(frames[0], frames[1]);
  assert.match(frames[0], /\+\.\.\.\.\.\. SAKURA standing by/);
  assert.match(frames[1], /\.\+\.\.\.\.\. SAKURA standing by/);
  assert.equal(frames.every((row) => row.indexOf("│") === 3 && row.lastIndexOf("│") === 76), true);
});

test("active operations use the thinker definition", () => {
  const stream = captureStream({ columns: 80 });
  const formatter = createWwTerminalFormatter({
    stream,
    env: { TERM: "xterm-256color", WW_ANIMATION: "on", WW_TERMINAL_ANIMATION_GLYPHS: "unicode" },
    setTimeoutImpl() { return 1; },
    clearTimeoutImpl() {},
  });
  assert.equal(formatter.animate("activeThinker", { label: "Coordinating fleet" }), true);
  const first = stripAnsi(stream.writes.at(-1)).replace(/\r/g, "");
  assert.match(first, /· Coordinating fleet/);
  formatter.stopAnimation();
});

test("Unicode rendering uses stable box and lifecycle glyphs", () => {
  const formatter = createWwTerminalFormatter({
    stream: captureStream({ columns: 80 }),
    title: "HINOKI",
    version: "0.1.0",
    env: { TERM: "xterm-256color", WW_TERMINAL_STATUS_GLYPHS: "unicode", WW_TERMINAL_ANIMATION_GLYPHS: "unicode" },
  });
  const output = formatter.format("WW service listening on 127.0.0.1:4851");
  assert.equal(formatter.unicode, true);
  const plain = stripAnsi(output);
  assert.match(plain, /╔[═]+╗/);
  assert.match(plain, /→ WW service listening/);
});

test("capability switches are granular", () => {
  const noColor = createWwTerminalFormatter({
    stream: captureStream({ columns: 80 }),
    title: "Sakura",
    version: "0.1.0",
    env: { NO_COLOR: "1", TERM: "xterm-256color", WW_TERMINAL_STATUS_GLYPHS: "unicode" },
  });
  const noColorOutput = noColor.format("WW service ready for Sakura");
  assert.equal(noColor.color, false);
  assert.equal(noColor.borders, true);
  assert.match(stripAnsi(noColorOutput), /╔[═]+╗/);
  assert.match(stripAnsi(noColorOutput), /│  ✓ WW service ready for Sakura/);
  assert.doesNotMatch(noColorOutput, /\u001b\[/);

  const dumb = createWwTerminalFormatter({
    stream: captureStream({ columns: 80 }),
    title: "Sakura",
    version: "0.1.0",
    env: { TERM: "dumb" },
  });
  const dumbOutput = dumb.format("WW service ready for Sakura");
  assert.equal(dumb.color, false);
  assert.equal(dumb.borders, false);
  assert.match(dumbOutput, /\+[-=]+\+/);
  assert.match(dumbOutput, /\|  \[OK\] WW service ready for Sakura/);

  const safeGlyphs = createWwTerminalFormatter({
    stream: captureStream({ columns: 80 }),
    title: "Sakura",
    version: "0.1.0",
    env: { TERM: "xterm-256color", WW_UNICODE: "0" },
  });
  const safeOutput = safeGlyphs.format("WW service ready for Sakura");
  assert.equal(safeGlyphs.color, true);
  assert.equal(safeGlyphs.borders, true);
  assert.equal(safeGlyphs.statusGlyphs, false);
  assert.match(stripAnsi(safeOutput), /╔[═]+╗/);
  assert.match(stripAnsi(safeOutput), /│  \[OK\] WW service ready for Sakura/);
});

test("Windows CMD capability path keeps the rich frame and safe status/motion glyphs", () => {
  const stream = captureStream({ columns: 80 });
  const formatter = createWwTerminalFormatter({
    stream,
    env: {
      TERM: "xterm-256color",
      WW_TERMINAL_PLATFORM: "win32",
      WW_TERMINAL_BORDERS: "unicode",
      WW_TERMINAL_STATUS_GLYPHS: "ascii",
      WW_TERMINAL_ANIMATION_GLYPHS: "ascii",
      WW_TERMINAL_COLOR: "on",
      WW_ANIMATION: "on",
    },
  });
  const ready = stripAnsi(formatter.format("WW service ready for Sakura"));
  assert.equal(formatter.borders, true);
  assert.equal(formatter.statusGlyphs, false);
  assert.equal(formatter.animationGlyphs, false);
  assert.match(ready, /╔[═]+╗/);
  assert.match(ready, /│  \[OK\] WW service ready for Sakura/);
  assert.equal(formatter.animate("idleShimmer", { label: "SAKURA standing by" }), true);
  const frame = stripAnsi(stream.writes.at(-1));
  assert.doesNotMatch(frame, /[?✓✻✶✽◌◉○·]/u);
  assert.match(frame, /\+\.\.\.\.\.\. SAKURA standing by/);
  formatter.stopAnimation();
});

test("ASCII animation mode never emits Unicode question-mark glyphs", () => {
  const stream = captureStream({ columns: 80 });
  const formatter = createWwTerminalFormatter({
    stream,
    env: { TERM: "xterm-256color", WW_UNICODE: "0", WW_ANIMATION: "on" },
  });
  assert.equal(formatter.animationEnabled, true);
  assert.equal(formatter.animate("asterisk", { label: "SAKURA standing by" }), true);
  const output = stripAnsi(stream.writes.join(""));
  assert.doesNotMatch(output, /[✢✶✻✽✦✧✓↻⟳⇄⇆◌◎◉○◍●◐◓◑◒▏▎▍▋▊▉█]/u);
  assert.match(output, /[.+*] SAKURA standing by/);
  formatter.stopAnimation();
});

test("redirected output stays plain and never captures animation frames", () => {
  const stream = captureStream({ isTTY: false, columns: 80 });
  const formatter = createWwTerminalFormatter({
    stream,
    title: "HINOKI",
    version: "0.1.0",
    env: { TERM: "xterm-256color", WW_ANIMATION: "on" },
  });
  assert.equal(resolveWwTerminalMode({ stream, env: { WW_ANIMATION: "on" } }).animation, false);
  assert.equal(formatter.animationEnabled, false);
  assert.equal(formatter.format("WW service listening on 127.0.0.1:4851"), "WW service listening on 127.0.0.1:4851");
  assert.deepEqual(stream.writes, []);
});

test("animation on/off is TTY-only and every registered frame is bounded", () => {
  const stream = captureStream({ columns: 80 });
  let nextTimer = 0;
  const pending = new Set();
  const formatter = createWwTerminalFormatter({
    stream,
    env: { TERM: "xterm-256color", WW_ANIMATION: "on" },
    setTimeoutImpl(callback) {
      const timer = ++nextTimer;
      pending.add(timer);
      void callback;
      return timer;
    },
    clearTimeoutImpl(timer) {
      pending.delete(timer);
    },
  });
  assert.equal(formatter.animationEnabled, true);
  assert.equal(formatter.animate("asterisk", { label: "thinking" }), true);
  assert.equal(formatter.stopAnimation(), true);
  assert.equal(pending.size, 0);
  assert.match(stream.writes.join(""), /\u001b\[2K\r/);

  const off = createWwTerminalFormatter({
    stream: captureStream({ columns: 80 }),
    env: { TERM: "xterm-256color", WW_ANIMATION: "off" },
  });
  assert.equal(off.animationEnabled, false);
  assert.equal(off.animate("pulse", { label: "sync" }), false);

  for (const definition of Object.values(WW_TERMINAL_ANIMATIONS)) {
    for (const frame of definition.frames) {
      assert.equal(visibleWwTerminalWidth(frame) <= 80, true);
    }
  }
  assert.deepEqual([...WW_TERMINAL_ASTERISK_STAGES], ["·", "✢", "*", "✶", "✻", "✽"]);
});

test("active tree renders stable connectors with independently advancing clocks", () => {
  const stream = captureStream({ columns: 100 });
  const timers = [];
  const formatter = createWwTerminalFormatter({
    stream,
    env: { TERM: "xterm-256color", WW_ANIMATION: "on", WW_TERMINAL_ANIMATION_GLYPHS: "unicode" },
    setTimeoutImpl(callback, delay) {
      const timer = { callback, delay, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimeoutImpl(timer) {
      if (timer) timer.cleared = true;
    },
  });
  assert.equal(formatter.animateTree({
    root: { id: "root", verb: "Coordinating", label: "fleet", frameMs: 100 },
    branches: [
      { id: "backtest", verb: "Backtesting", label: "", frameMs: 200 },
      { id: "rebalance", verb: "Rebalancing", label: "", frameMs: 300 },
    ],
  }), true);
  assert.deepEqual(timers.map((timer) => timer.delay), [100, 200, 300]);
  const initial = stripAnsi(stream.writes.at(-1)).replace(/\r/g, "").split("\n");
  timers[1].callback();
  const branchOnly = stripAnsi(stream.writes.at(-1)).replace(/\r/g, "").split("\n");
  assert.equal(initial[0].includes("· Coordinating fleet"), true);
  assert.equal(branchOnly[0].includes("· Coordinating fleet"), true);
  assert.notEqual(initial[1], branchOnly[1]);
  assert.equal(initial[2], branchOnly[2]);
  for (const row of branchOnly) {
    assert.equal(row.indexOf("│"), 3);
    assert.equal(row.lastIndexOf("│"), 96);
    assert.equal(visibleWwTerminalWidth(row), 97);
  }
  assert.equal(formatter.stopAnimation(), true);
  assert.equal(timers.filter((timer) => timer.cleared).length, 3);
});

test("active tree exposes per-branch stall state and updates live rows", () => {
  const stream = captureStream({ columns: 80 });
  const timers = [];
  const snapshots = [];
  const animator = createWwTerminalAnimator({
    stream,
    env: { TERM: "xterm-256color", WW_ANIMATION: "on" },
    setTimeoutImpl(callback) {
      const timer = { callback };
      timers.push(timer);
      return timer;
    },
    clearTimeoutImpl() {},
  });
  assert.equal(animator.startTree({
    root: { id: "root", label: "fleet" },
    branches: [{ id: "slow", verb: "Inspecting", stallMs: 3_500 }],
    renderTree(state) {
      snapshots.push(state);
      return [`${state.root.frame} ${state.root.label}`, `${state.branches[0].frame} ${state.branches[0].verb}`];
    },
  }), true);
  assert.equal(snapshots.at(-1).branches[0].stalled, true);
  assert.equal(animator.updateTree({
    root: { id: "root", label: "fleet" },
    branches: [{ id: "new", verb: "Verifying", stallMs: 0 }],
  }), true);
  assert.equal(snapshots.at(-1).branches[0].verb, "Verifying");
  assert.equal(animator.stop(), true);
  assert.equal(timers.length, 3);
});

test("narrow terminals truncate inside the panel without breaking borders", () => {
  for (const columns of [8, 9, 10, 16]) {
    const stream = captureStream({ columns });
    const formatter = createWwTerminalFormatter({
      stream,
      env: { TERM: "xterm-256color", WW_ANIMATION: "on" },
      setTimeoutImpl() { return 1; },
      clearTimeoutImpl() {},
    });
    formatter.animate("idleShimmer", { label: "SAKURA standing by" });
    const row = stripAnsi(stream.writes.at(-1)).replace(/\r/g, "");
    const margin = Math.max(0, (columns - formatter.panelWidth) / 2);
    assert.equal(row.indexOf("│"), margin);
    assert.equal(row.lastIndexOf("│"), margin + formatter.panelWidth - 1);
    assert.equal(visibleWwTerminalWidth(row), margin + formatter.panelWidth);
    formatter.stopAnimation();
  }
});

test("animation termination clears timers and responds to SIGINT/SIGTERM", () => {
  const stream = captureStream({ columns: 80 });
  const processLike = new EventEmitter();
  const pending = new Set();
  const animator = createWwTerminalAnimator({
    stream,
    env: { TERM: "xterm-256color", WW_ANIMATION: "on" },
    setTimeoutImpl(callback) {
      const timer = pending.size + 1;
      pending.add(timer);
      void callback;
      return timer;
    },
    clearTimeoutImpl(timer) {
      pending.delete(timer);
    },
  });
  assert.equal(animator.bindSignals(processLike), true);
  assert.equal(animator.start("pulse", { label: "sync" }), true);
  processLike.emit("SIGINT");
  assert.equal(animator.active, false);
  assert.equal(pending.size, 0);
  assert.equal(stream.writes.at(-1), "\u001b[2K\r");
});

test("terminal text redacts sensitive assignments before display or logging", () => {
  assert.equal(
    sanitiseWwTerminalText("Config: token=secret-value password=hunter2"),
    "Config: token=[REDACTED] password=[REDACTED]",
  );
});
