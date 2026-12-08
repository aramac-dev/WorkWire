import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  collapseLogLines,
  createLogFolder,
  createLogRowFolder,
  createRotatingLogFile,
  formatLogSpan,
  humanizeLogText,
  logFoldHeat,
  logFoldKey,
  logFoldRepeatCount,
} from "../lib/ww-log-fold.mjs";

const EPERM = (pid, hex) => `WorkWire beacon peer handler failed: EPERM: operation not permitted, rename 'C:\\Users\\Sakura\\.config\\workwire\\ww-config.json.${pid}.${hex}.tmp' -> 'C:\\Users\\Sakura\\.config\\workwire\\ww-config.json'`;

test("fold keys ignore timestamps, ids and hashes but keep distinct facts apart", () => {
  assert.equal(
    logFoldKey(`[2026-12-08T20:10:56.068Z] ${EPERM(8796, "2dafa690571f6e8e")}`),
    logFoldKey(EPERM(8796, "369400953038724e")),
  );
  assert.equal(
    logFoldKey("copied requests/feb6289656b173150b6951d27db84aeb8af3f8b35be91d70990ba24bca0a391c.json"),
    logFoldKey("copied requests/10e0e9c903b4e713478e0c171bb6381405086522a5fcacb4310ff1c3cc29a3d7.json"),
  );
  assert.equal(logFoldKey("[20:10:56] conflict 5f3033cc-1796700068902"), logFoldKey("conflict 9e023511-1796753853000"));
  assert.notEqual(logFoldKey("- http://192.168.8.103:4851"), logFoldKey("- http://127.0.0.1:4851"));
  assert.equal(logFoldKey("retry in 3s", { digits: true }), logFoldKey("retry in 12s", { digits: true }));
  assert.equal(logFoldKey("Boom  ↻ ×37 more in 2m · ×40 since 2m ago"), logFoldKey("Boom"));
  assert.equal(logFoldRepeatCount("Boom  ↻ ×37 more in 2m"), 37);
  assert.equal(logFoldRepeatCount("Boom"), 1);
});

test("a storm prints a burst, then one summary per widening window, and never merges distinct lines", () => {
  let clock = 0;
  const out = [];
  const folder = createLogFolder({ emit: (text) => out.push(text), now: () => clock, burst: 3, windowMs: 60_000, maxWindowMs: 240_000 });
  // Sakura's loop: the same EPERM four times every 2.5 s, interleaved with the mirror relink.
  for (let tick = 0; tick < 24 * 10; tick += 1) {
    clock = tick * 2_500;
    for (let copy = 0; copy < 4; copy += 1) folder.push(EPERM(8796, "2dafa690571f6e8e"));
    if (tick % 2 === 0) folder.push("WorkWire mirror linked with 192.168.8.104:4851 at /home/hinoki/WorkWire");
  }
  clock += 300_000;
  folder.flush();
  const eperm = out.filter((line) => line.includes("EPERM"));
  const linked = out.filter((line) => line.includes("mirror linked"));
  // 960 raw EPERM lines over 10 minutes collapse to a handful.
  assert.ok(eperm.length <= 8, `${eperm.length} EPERM lines`);
  assert.equal(eperm.filter((line) => !line.includes("↻")).length, 3);
  const suppressedTotal = eperm.reduce((sum, line) => sum + (line.includes("↻") ? logFoldRepeatCount(line) : 1), 0);
  assert.equal(suppressedTotal, 960);
  assert.ok(linked.length <= 8, `${linked.length} linked lines`);
  // A key that stormed is kept one more (widened) window, then forgotten.
  assert.ok(folder.stats().every((entry) => entry.windowMs === 240_000 && entry.suppressed === 0));
  clock += 240_000;
  folder.flush();
  assert.equal(folder.stats().length, 0, "quiet keys are forgotten after their summary");

  const facts = [];
  const plain = createLogFolder({ emit: (text) => facts.push(text), now: () => 0 });
  for (const host of ["127.0.0.1", "localhost", "192.168.8.103", "10.0.0.5", "172.16.0.9"]) plain.push(`- http://${host}:4851`);
  assert.equal(facts.length, 5);
});

test("muted heartbeats never print and a closed folder reports its tail", () => {
  let clock = 0;
  const out = [];
  const folder = createLogFolder({ emit: (text) => out.push(text), now: () => clock, mute: [/\[KEEPALIVE\]/u] });
  assert.equal(folder.push("[KEEPALIVE] tick"), "muted");
  for (let index = 0; index < 5; index += 1) folder.push("disk full");
  folder.close();
  assert.deepEqual(out.slice(0, 3), ["disk full", "disk full", "disk full"]);
  assert.match(out[3], /^disk full {2}↻ ×2 more in 0s · ×5 since 0s ago$/u);
});

test("row folder keeps one row per recurring line, moves it to the bottom, and heats up", () => {
  const rows = createLogRowFolder({ maxRows: 3 });
  rows.add({ at: 1_000, text: EPERM(8796, "aaaaaa1111") });
  rows.add({ at: 2_000, text: "WorkWire mirror linked with 192.168.8.104:4851" });
  const third = rows.add({ at: 3_000, text: `${EPERM(8796, "bbbbbb2222")}  ↻ ×8 more in 1m` });
  assert.equal(third.count, 9);
  assert.equal(third.firstAt, 1_000);
  assert.equal(third.heat, 1);
  assert.equal(third.text.includes("↻"), false);
  assert.deepEqual(rows.rows().map((row) => row.count), [1, 9]);
  rows.add({ at: 4_000, text: "a" });
  rows.add({ at: 5_000, text: "b" });
  assert.equal(rows.rows().length, 3);
  assert.equal(logFoldHeat(1), 0);
  assert.equal(logFoldHeat(10), 2);
  assert.equal(logFoldHeat(250), 3);
});

test("helpers collapse traces, humanize by product rules, and format spans", () => {
  assert.equal(collapseLogLines("Error: boom\n    at a\n    at b\n"), "Error: boom  (+2 trace lines)");
  assert.equal(collapseLogLines("single"), "single");
  assert.equal(humanizeLogText("connect ECONNREFUSED 10.0.0.2:4851", [[/connect ECONNREFUSED (\S+)/u, "$1 refused the connection"]]), "10.0.0.2:4851 refused the connection");
  assert.equal(formatLogSpan(45_000), "45s");
  assert.equal(formatLogSpan(200_000), "3m 20s");
  assert.equal(formatLogSpan(120_000), "2m");
  assert.equal(formatLogSpan(3_900_000), "1h 05m");
});

test("rotating log file rolls over past its size cap", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "ww-log-fold-"));
  try {
    const filePath = path.join(directory, "ww.log");
    const file = createRotatingLogFile({ filePath, maxBytes: 64, checkEvery: 1 });
    for (let index = 0; index < 10; index += 1) file.append(`line ${index} ${"x".repeat(20)}\n`);
    const current = await fs.readFile(filePath, "utf8");
    const previous = await fs.readFile(`${filePath}.1`, "utf8");
    assert.ok(Buffer.byteLength(current) <= 64 + 32);
    assert.match(previous, /line \d/u);
    assert.match(current, /line 9/u);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});
