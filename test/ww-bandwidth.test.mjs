import test from "node:test";
import assert from "node:assert/strict";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  createWwBandwidthGovernor,
  normalizeTransferRate,
  WW_DEFAULT_TRANSFER_RATE_BYTES_PER_SECOND,
  WW_MEBIBYTE,
} from "../lib/ww-bandwidth.mjs";

test("WorkWire defaults to a fast ceiling with meaningful gigabit internet headroom", () => {
  assert.equal(WW_DEFAULT_TRANSFER_RATE_BYTES_PER_SECOND, 24 * WW_MEBIBYTE);
  assert.equal(normalizeTransferRate("invalid"), WW_DEFAULT_TRANSFER_RATE_BYTES_PER_SECOND);
  assert.equal(normalizeTransferRate(-1), WW_DEFAULT_TRANSFER_RATE_BYTES_PER_SECOND);
  assert.equal(normalizeTransferRate(0), 0);
});

test("bandwidth governor shares one aggregate allowance across concurrent streams", async () => {
  const governor = createWwBandwidthGovernor({
    bytesPerSecond: 64 * 1024,
    burstBytes: 8 * 1024,
  });
  const sink = () => new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  const startedAt = performance.now();

  await Promise.all([
    pipeline(Readable.from([Buffer.alloc(32 * 1024)]), governor.createTransform(), sink()),
    pipeline(Readable.from([Buffer.alloc(32 * 1024)]), governor.createTransform(), sink()),
  ]);

  const elapsedMs = performance.now() - startedAt;
  assert.ok(elapsedMs >= 750, `aggregate governor completed too quickly in ${elapsedMs.toFixed(1)} ms`);
  assert.ok(elapsedMs < 2_500, `aggregate governor completed too slowly in ${elapsedMs.toFixed(1)} ms`);
  assert.equal(governor.getStatus().transferredBytes, 64 * 1024);
});

test("bandwidth governor restores only the configured burst after idle time", async () => {
  let now = 1_000;
  const waits = [];
  const governor = createWwBandwidthGovernor({
    bytesPerSecond: 100,
    burstBytes: 100,
    clock: () => now,
    async delay(delayMs) {
      waits.push(delayMs);
      now += delayMs;
    },
  });

  await governor.waitFor(100);
  assert.deepEqual(waits, []);
  await governor.waitFor(50);
  assert.deepEqual(waits, [500]);
  now += 5_000;
  await governor.waitFor(100);
  assert.deepEqual(waits, [500]);
});

test("bandwidth governor coalesces tiny timer waits without losing rate debt", async () => {
  let now = 0;
  const waits = [];
  const governor = createWwBandwidthGovernor({
    bytesPerSecond: 1_000,
    burstBytes: 1,
    delayQuantumMs: 8,
    clock: () => now,
    async delay(delayMs) {
      waits.push(delayMs);
      now += delayMs;
    },
  });

  for (let index = 0; index < 10; index += 1) await governor.waitFor(1);
  assert.equal(waits.length, 1);
  assert.equal(waits[0], 8);
  assert.equal(governor.getStatus().transferredBytes, 10);
  assert.equal(governor.getStatus().delayQuantumMs, 8);
});

test("disabled governor is a zero-overhead readable pass-through", () => {
  const governor = createWwBandwidthGovernor({ bytesPerSecond: 0 });
  const readable = Readable.from([Buffer.from("unlimited")]);
  assert.equal(governor.enabled, false);
  assert.equal(governor.wrap(readable), readable);
});
