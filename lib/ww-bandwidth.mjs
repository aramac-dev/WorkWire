import { Transform, pipeline } from "node:stream";

export const WW_MEBIBYTE = 1024 * 1024;
export const WW_DEFAULT_TRANSFER_RATE_BYTES_PER_SECOND = 24 * WW_MEBIBYTE;
export const WW_DEFAULT_TRANSFER_BURST_BYTES = 2 * WW_MEBIBYTE;
export const WW_DEFAULT_TRANSFER_DELAY_QUANTUM_MS = 8;
export const WW_MAX_TRANSFER_RATE_BYTES_PER_SECOND = 10 * 1024 * WW_MEBIBYTE;

export function normalizeTransferRate(value, fallback = WW_DEFAULT_TRANSFER_RATE_BYTES_PER_SECOND) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) {
    return Math.max(0, Math.min(
      WW_MAX_TRANSFER_RATE_BYTES_PER_SECOND,
      Number(fallback) || 0,
    ));
  }
  return Math.max(0, Math.min(WW_MAX_TRANSFER_RATE_BYTES_PER_SECOND, Math.floor(numeric)));
}

export function normalizeTransferBurst(value, fallback = WW_DEFAULT_TRANSFER_BURST_BYTES) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return Math.max(1, Math.floor(Number(fallback) || WW_DEFAULT_TRANSFER_BURST_BYTES));
  }
  return Math.max(1, Math.floor(numeric));
}

function defaultDelay(delayMs) {
  return new Promise((resolve) => {
    setTimeout(resolve, Math.max(0, delayMs));
  });
}

export function createWwBandwidthGovernor({
  bytesPerSecond = 0,
  burstBytes = WW_DEFAULT_TRANSFER_BURST_BYTES,
  delayQuantumMs = WW_DEFAULT_TRANSFER_DELAY_QUANTUM_MS,
  clock = () => performance.now(),
  delay = defaultDelay,
} = {}) {
  const normalizedRate = normalizeTransferRate(bytesPerSecond, 0);
  const normalizedBurst = normalizeTransferBurst(burstBytes);
  const normalizedDelayQuantumMs = Math.max(0, Number(delayQuantumMs) || 0);
  const burstWindowMs = normalizedRate > 0
    ? (normalizedBurst / normalizedRate) * 1_000
    : 0;
  let nextAvailableAt = Number(clock()) - burstWindowMs;
  let transferredBytes = 0;
  let delayedMilliseconds = 0;

  async function waitFor(byteLength = 0) {
    const bytes = Math.max(0, Number(byteLength) || 0);
    if (normalizedRate <= 0 || bytes <= 0) return;

    const now = Number(clock());
    nextAvailableAt = Math.max(nextAvailableAt, now - burstWindowMs);
    nextAvailableAt += (bytes / normalizedRate) * 1_000;
    const waitMs = Math.max(0, nextAvailableAt - now);
    transferredBytes += bytes;
    // Windows commonly delivers sub-millisecond timers at a much coarser
    // cadence. Accumulate that scheduling debt and pay it in one bounded
    // quantum; otherwise 64 KiB HTTP chunks can turn the configured ceiling
    // into a substantially lower accidental limit without preserving more
    // headroom.
    if (waitMs > 0 && (normalizedDelayQuantumMs === 0 || waitMs >= normalizedDelayQuantumMs)) {
      delayedMilliseconds += waitMs;
      await delay(waitMs);
    }
  }

  function createTransform() {
    return new Transform({
      transform(chunk, _encoding, callback) {
        void waitFor(chunk?.length || 0).then(
          () => callback(null, chunk),
          (error) => callback(error),
        );
      },
    });
  }

  function wrap(readable) {
    if (normalizedRate <= 0) return readable;
    const limiter = createTransform();
    pipeline(readable, limiter, (error) => {
      if (error && !limiter.destroyed) limiter.destroy(error);
    });
    return limiter;
  }

  return {
    bytesPerSecond: normalizedRate,
    burstBytes: normalizedBurst,
    delayQuantumMs: normalizedDelayQuantumMs,
    enabled: normalizedRate > 0,
    waitFor,
    createTransform,
    wrap,
    getStatus() {
      return {
        enabled: normalizedRate > 0,
        bytesPerSecond: normalizedRate,
        burstBytes: normalizedBurst,
        delayQuantumMs: normalizedDelayQuantumMs,
        transferredBytes,
        delayedMilliseconds,
      };
    },
  };
}
