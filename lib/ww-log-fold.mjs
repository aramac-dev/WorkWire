// Smart log counter: the machine-wide standard for keeping repeating log
// lines readable. Canonical copy:
//   /home/hinoki/.agents/skills/machine-reuse/scripts/log-fold.mjs
// (spec and provenance: references/log-fold.md). Product copies such as
// WorkWire lib/ww-log-fold.mjs are byte-identical: change the canonical
// file, run its tests, then copy it over.
//
// Distilled from Moonstate's casino text log (runtime/casino_bot.py:
// digit-normalized repeat keys, sticky recurring rows bumped to the bottom
// with how long they have repeated, multi-line dumps collapsed to one line,
// heartbeat muting, full detail kept in the forensic file) and WorkWire's
// service console, plus what both lacked: keys that also survive hex ids,
// paths and addresses; folding across interleaved lines, not only
// consecutive ones; counted suppression with widening windows for files;
// heat levels by count; and size-capped files.
import fs from "node:fs";

const FOLD_SUFFIX_RE = /\s+↻ ×\d+ more\b.*$/u;
const FOLD_SUFFIX_COUNT_RE = /\s+↻ ×(\d+) more\b/u;
const ISO_PREFIX_RE = /^\s*\[?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?\]?\s*/u;
const CLOCK_PREFIX_RE = /^\s*\[\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?\]\s*/u;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/giu;
const HEX_RE = /\b(?=[0-9a-f]*\d)[0-9a-f]{6,}\b/giu;
const NUMBER_RE = /\d+/gu;
const NUMBER_RUN_RE = /#(?:[.:,_-]?#)+/gu;

export const LOG_FOLD_HEAT_STEPS = Object.freeze([3, 10, 100]);

// The identity of a line, minus what changes between repeats of the same
// event: timestamps, UUIDs, hashes, temp-file suffixes, and any run of six
// or more hex digits (epoch stamps, long pids, request ids). Short numbers
// (ports, addresses, counts) stay, so "- http://10.0.0.2:4851" and
// "- http://10.0.0.3:4851" remain two facts. `digits: true` also folds every
// number, Moonstate's streak rule, for views where counters are noise.
export function logFoldKey(text = "", { digits = false } = {}) {
  const value = String(text ?? "")
    .split(/\r?\n/u, 1)[0]
    .replace(FOLD_SUFFIX_RE, "")
    .replace(ISO_PREFIX_RE, "")
    .replace(CLOCK_PREFIX_RE, "")
    .replace(UUID_RE, "#")
    .replace(HEX_RE, "#");
  return (digits ? value.replace(NUMBER_RE, "#").replace(NUMBER_RUN_RE, "#") : value)
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase()
    .slice(0, 240);
}

// How many occurrences one incoming line stands for: a stream summary
// ("… ↻ ×37 more in 2m") carries the lines it suppressed.
export function logFoldRepeatCount(text = "") {
  const match = FOLD_SUFFIX_COUNT_RE.exec(String(text ?? ""));
  return match ? Math.max(1, Number(match[1]) || 1) : 1;
}

export function stripLogFoldSuffix(text = "") {
  return String(text ?? "").replace(FOLD_SUFFIX_RE, "");
}

// 0 calm, 1 warm (×3), 2 hot (×10), 3 storm (×100).
export function logFoldHeat(count = 1, steps = LOG_FOLD_HEAT_STEPS) {
  return steps.filter((step) => Number(count) >= step).length;
}

export function formatLogSpan(ms = 0) {
  const total = Math.max(0, Math.floor(Number(ms) / 1000) || 0);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, "0")}m`;
  if (minutes > 0) return seconds ? `${minutes}m ${String(seconds).padStart(2, "0")}s` : `${minutes}m`;
  return `${seconds}s`;
}

// A multi-line dump (stack trace, JSON) becomes its first line plus a count;
// the full text belongs in the forensic file, not the live view.
export function collapseLogLines(text = "") {
  const value = String(text ?? "");
  if (!value.includes("\n")) return value;
  const [head, ...rest] = value.split(/\r?\n/u);
  const frames = rest.filter((line) => line.trim()).length;
  return frames ? `${head.trimEnd()}  (+${frames} trace lines)` : head.trimEnd();
}

// Rewrite known machine-gun library errors into one human clause. Rules are
// [RegExp, replacement] pairs owned by the product; apply them to live views
// only, so the forensic file keeps the original wording for searches.
export function humanizeLogText(text = "", rules = []) {
  let value = String(text ?? "");
  for (const [pattern, replacement] of rules) value = value.replace(pattern, replacement);
  return value;
}

// Stream sinks (files, stdout pipes): each key prints its first `burst`
// lines per window, then is counted silently. When the window closes, one
// summary line reports what was held back, and a key that is still storming
// gets a window twice as long (up to maxWindowMs) with no burst, so a
// permanent error settles at one line per quarter hour instead of thousands.
export function createLogFolder({
  emit,
  burst = 3,
  windowMs = 60_000,
  maxWindowMs = 15 * 60_000,
  maxKeys = 512,
  mute = [],
  keyOf = logFoldKey,
  now = Date.now,
  autoFlushMs = 0,
} = {}) {
  if (typeof emit !== "function") throw new TypeError("createLogFolder needs an emit(text, meta, info) function.");
  const entries = new Map();

  const summarize = (entry, at) => {
    if (entry.suppressed <= 0) return false;
    const suppressed = entry.suppressed;
    entry.suppressed = 0;
    emit(
      `${entry.lastText}  ↻ ×${suppressed} more in ${formatLogSpan(at - entry.windowStart)} · ×${entry.count} since ${formatLogSpan(at - entry.firstAt)} ago`,
      entry.lastMeta,
      { key: entry.key, count: entry.count, suppressed, summary: true },
    );
    return true;
  };

  const rollWindow = (entry, at) => {
    const stormy = summarize(entry, at);
    entry.storming = stormy;
    entry.windowStart = at;
    entry.windowCount = 0;
    entry.windowMs = stormy ? Math.min(entry.windowMs * 2, maxWindowMs) : windowMs;
  };

  const api = {
    push(text, meta) {
      const line = String(text ?? "");
      if (mute.some((pattern) => pattern.test(line))) return "muted";
      const at = now();
      const key = keyOf(line);
      let entry = entries.get(key);
      if (entry && at - entry.lastAt > entry.windowMs * 2) {
        summarize(entry, entry.lastAt);
        entries.delete(key);
        entry = null;
      }
      if (entry) {
        entries.delete(key);
      } else {
        while (entries.size >= maxKeys) {
          const oldest = entries.values().next().value;
          summarize(oldest, at);
          entries.delete(oldest.key);
        }
        entry = {
          key, count: 0, suppressed: 0, windowCount: 0, storming: false,
          firstAt: at, lastAt: at, windowStart: at, windowMs, lastText: line, lastMeta: meta,
        };
      }
      entries.set(key, entry);
      if (at - entry.windowStart >= entry.windowMs) rollWindow(entry, at);
      entry.count += 1;
      entry.windowCount += 1;
      entry.lastAt = at;
      entry.lastText = line;
      entry.lastMeta = meta;
      if (entry.windowCount <= (entry.storming ? 0 : burst)) {
        emit(line, meta, { key, count: entry.count, suppressed: 0, summary: false });
        return "emitted";
      }
      entry.suppressed += 1;
      return "suppressed";
    },
    // Close every window that has run out; call it from a timer so a storm
    // that stops still reports its tail. `force` closes all of them now.
    flush({ force = false } = {}) {
      const at = now();
      for (const entry of [...entries.values()]) {
        if (!force && at - entry.windowStart < entry.windowMs) continue;
        const quiet = entry.suppressed === 0 && at - entry.lastAt >= entry.windowMs;
        rollWindow(entry, at);
        if (quiet || force) entries.delete(entry.key);
      }
    },
    close() {
      if (timer) clearInterval(timer);
      timer = null;
      api.flush({ force: true });
    },
    stats() {
      return [...entries.values()].map(({ key, count, suppressed, firstAt, lastAt, windowMs: span }) => ({
        key, count, suppressed, firstAt, lastAt, windowMs: span,
      }));
    },
  };
  let timer = autoFlushMs > 0 ? setInterval(() => api.flush(), autoFlushMs) : null;
  timer?.unref?.();
  return api;
}

// Live views (panels, consoles): one row per key. A repeat updates its row's
// count and moves it to the bottom, even when other lines came in between,
// so a recurring error reads as one row that says how often and since when.
export function createLogRowFolder({ maxRows = 300, keyOf = logFoldKey } = {}) {
  const rows = new Map();
  return {
    add(line = {}) {
      const rawText = String(line.text ?? "");
      const text = stripLogFoldSuffix(rawText);
      const key = line.key || keyOf(text);
      const at = Number(line.at) || Date.now();
      const previous = rows.get(key);
      const count = (previous?.count || 0) + logFoldRepeatCount(rawText);
      const row = {
        ...line,
        key,
        text,
        at,
        firstAt: previous?.firstAt || at,
        count,
        heat: logFoldHeat(count),
      };
      rows.delete(key);
      rows.set(key, row);
      while (rows.size > maxRows) rows.delete(rows.keys().next().value);
      return row;
    },
    rows() {
      return [...rows.values()];
    },
    clear() {
      rows.clear();
    },
  };
}

// Append-only log files never grow without bound: past maxBytes the file
// becomes name.1 (older generations shift up to `keep`) and a fresh file
// starts. Size is checked on the first append and every `checkEvery` after.
export function createRotatingLogFile({
  filePath,
  maxBytes = 8 * 1024 * 1024,
  keep = 1,
  checkEvery = 128,
  fsImpl = fs,
} = {}) {
  let writes = 0;
  const rotateIfLarge = () => {
    const size = fsImpl.statSync(filePath, { throwIfNoEntry: false })?.size || 0;
    if (size < maxBytes) return false;
    for (let generation = keep; generation >= 1; generation -= 1) {
      const from = generation === 1 ? filePath : `${filePath}.${generation - 1}`;
      try {
        fsImpl.renameSync(from, `${filePath}.${generation}`);
      } catch {}
    }
    return true;
  };
  return {
    append(text) {
      try {
        if (writes % checkEvery === 0) rotateIfLarge();
      } catch {}
      writes += 1;
      fsImpl.appendFileSync(filePath, text, "utf8");
    },
    rotateIfLarge,
  };
}
