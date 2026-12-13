// Recovery store retention: settled cases keep full detail for a bounded
// window, then collapse into one compact history line per case. History is
// partitioned by the UTC day the case was created, which is also encoded in
// every case and job ID, so an archived lookup opens one small file.
import fs from "node:fs/promises";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

// Windows chosen from observed use (2026-12-13, 19,519 cases): Minibot reuses
// a succeeded job by exact goal and fingerprint, and no Minibot goal repeated
// more than an hour after success (p99 4.3 h over all goals, those being
// generic exec/shell goals that nothing looks up). A day of full detail for
// routine success covers resumed runs; failures stay two weeks for diagnosis.
export const DEFAULT_RECOVERY_RETENTION = Object.freeze({
  succeededDetailMs: DAY_MS,
  unsuccessfulDetailMs: 14 * DAY_MS,
  emptyCaseMs: 30 * DAY_MS,
  historyDays: 180,
  uploadGraceMs: DAY_MS,
  temporaryGraceMs: HOUR_MS,
  // Exited terminals are read back within minutes; each kept record is
  // rewritten with state.json on every terminal event.
  sessionMs: 3 * DAY_MS,
  batchSize: 250,
});

export const TERMINAL_JOB_STATES = Object.freeze(new Set(["succeeded", "failed", "canceled", "abandoned"]));
const PROTECTED_CASE_STATES = new Set(["running", "stopped"]);
const SETTLED_CASE_STATES = new Set(["completed", "failed", "abandoned"]);
const TAIL_CHARS = 300;

export function resolveRecoveryRetention(overrides = {}) {
  const policy = { ...DEFAULT_RECOVERY_RETENTION };
  for (const [key, value] of Object.entries(overrides || {})) {
    if (key in policy && Number.isFinite(Number(value)) && Number(value) >= 0) policy[key] = Number(value);
  }
  return Object.freeze(policy);
}

function time(value) {
  const parsed = Date.parse(value || "");
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Milliseconds encoded by generateRecoveryId(), or 0. */
export function recoveryIdTime(id) {
  const match = /^[A-Za-z0-9]{1,12}_([0-9a-z]{10})/u.exec(String(id || ""));
  const value = match ? Number.parseInt(match[1], 36) : 0;
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

export function historyDay(milliseconds) {
  return new Date(milliseconds).toISOString().slice(0, 10);
}

/**
 * Decide whether a case may leave the detailed store and when.
 * A case is settled when every job is terminal and nothing else can revive it.
 */
export function classifyCaseRetention(caseRecord, jobs = [], now = Date.now(), policy = DEFAULT_RECOVERY_RETENTION) {
  if (PROTECTED_CASE_STATES.has(caseRecord?.state)) return { settled: false, reason: `case ${caseRecord.state}` };
  const active = jobs.find((job) => !TERMINAL_JOB_STATES.has(job.state));
  if (active) return { settled: false, reason: `job ${active.state}` };
  const lastActivity = Math.max(time(caseRecord?.updatedAt), time(caseRecord?.createdAt),
    ...jobs.map((job) => time(job.updatedAt)));
  if (jobs.length === 0) {
    const window = SETTLED_CASE_STATES.has(caseRecord?.state) ? policy.unsuccessfulDetailMs : policy.emptyCaseMs;
    return { settled: true, outcome: caseRecord?.state || "open", dueAt: lastActivity + window, lastActivity };
  }
  const succeeded = jobs.every((job) => job.state === "succeeded") && caseRecord?.state !== "failed";
  const window = succeeded ? policy.succeededDetailMs : policy.unsuccessfulDetailMs;
  return { settled: true, outcome: succeeded ? "succeeded" : "unsuccessful", dueAt: lastActivity + window, lastActivity };
}

function tail(value) {
  const text = String(value || "");
  return text.length > TAIL_CHARS ? text.slice(-TAIL_CHARS) : text;
}

function compactStep(step = {}) {
  const command = step.result && typeof step.result === "object" ? step.result : {};
  const record = { id: step.stepId, ok: step.ok === true };
  if (Number.isInteger(command.exitCode)) record.exit = command.exitCode;
  if (command.timedOut) record.timedOut = true;
  if (Number.isFinite(command.durationMs)) record.ms = command.durationMs;
  if (step.ok !== true) {
    if (step.code) record.code = step.code;
    if (step.message) record.message = tail(step.message);
    if (command.stderrTail) record.stderr = tail(command.stderrTail);
    else if (command.stdoutTail) record.stdout = tail(command.stdoutTail);
  }
  return record;
}

/** One compact line that keeps identity, outcome and timing of a case. */
export function summarizeCaseForHistory(caseRecord, jobs = [], { artifactCount = 0, now = Date.now() } = {}) {
  const summary = {
    v: 1,
    id: caseRecord.id,
    goal: caseRecord.goal,
    targetAgentId: caseRecord.targetAgentId || "",
    state: caseRecord.state,
    createdAt: caseRecord.createdAt,
    updatedAt: caseRecord.updatedAt,
    createdBy: caseRecord.createdBy,
    archivedAt: new Date(now).toISOString(),
    jobs: jobs.map((job) => {
      const record = {
        id: job.id,
        state: job.state,
        attempt: job.attempt,
        createdAt: job.createdAt,
        startedAt: job.startedAt,
        updatedAt: job.updatedAt,
        createdBy: job.createdBy,
      };
      if (job.goal && job.goal !== caseRecord.goal) record.goal = job.goal;
      if (job.metadata && Object.keys(job.metadata).length) record.metadata = job.metadata;
      if (job.result) {
        record.ok = job.result.ok === true;
        record.steps = (job.result.steps || []).map(compactStep);
      }
      if (job.reason) record.reason = tail(job.reason);
      return record;
    }),
  };
  if (caseRecord.metadata && Object.keys(caseRecord.metadata).length) summary.metadata = caseRecord.metadata;
  if (artifactCount) summary.artifacts = artifactCount;
  return summary;
}

/** The job's archived form, shaped like a live job record. */
export function archivedJobRecord(summary, jobSummary) {
  return {
    ...jobSummary,
    caseId: summary.id,
    targetAgentId: summary.targetAgentId,
    goal: jobSummary.goal || summary.goal,
    metadata: jobSummary.metadata || {},
    archived: true,
  };
}

export function createRecoveryHistory({ root, fsImpl = fs } = {}) {
  const directory = path.join(root, "history");

  function dayPath(day) {
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(day)) throw new TypeError(`Invalid history day ${day}.`);
    return path.join(directory, `${day}.jsonl.gz`);
  }

  async function readDay(day) {
    let bytes;
    try {
      bytes = await fsImpl.readFile(dayPath(day));
    } catch (error) {
      if (error?.code === "ENOENT") return [];
      throw error;
    }
    return gunzipSync(bytes).toString("utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  }

  // Rewrite the day atomically. Re-archiving the same case after a crash
  // replaces its line instead of duplicating it.
  async function appendDay(day, summaries) {
    if (!summaries.length) return;
    await fsImpl.mkdir(directory, { recursive: true, mode: 0o700 });
    const byId = new Map((await readDay(day)).map((record) => [record.id, record]));
    for (const summary of summaries) byId.set(summary.id, summary);
    const body = [...byId.values()].map((record) => JSON.stringify(record)).join("\n");
    const filename = dayPath(day);
    const temporary = `${filename}.${process.pid}.tmp`;
    const handle = await fsImpl.open(temporary, "w", 0o600);
    try {
      await handle.writeFile(gzipSync(`${body}\n`, { level: 9 }));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fsImpl.rename(temporary, filename);
  }

  async function append(summaries) {
    const byDay = new Map();
    for (const summary of summaries) {
      const day = historyDay(time(summary.createdAt) || recoveryIdTime(summary.id) || Date.now());
      if (!byDay.has(day)) byDay.set(day, []);
      byDay.get(day).push(summary);
    }
    for (const [day, records] of byDay) await appendDay(day, records);
  }

  function candidateDays(id, spanDays) {
    const created = recoveryIdTime(id);
    if (!created) return [];
    const days = [];
    for (let offset = -1; offset <= spanDays; offset += 1) days.push(historyDay(created - offset * DAY_MS));
    return days;
  }

  async function findCase(caseId) {
    for (const day of candidateDays(caseId, 1)) {
      const found = (await readDay(day)).find((record) => record.id === caseId);
      if (found) return found;
    }
    return null;
  }

  // A job is created in a case that already exists, so look back a week.
  async function findJob(jobId) {
    for (const day of candidateDays(jobId, 7)) {
      for (const summary of await readDay(day)) {
        const job = summary.jobs?.find((record) => record.id === jobId);
        if (job) return archivedJobRecord(summary, job);
      }
    }
    return null;
  }

  async function listDays() {
    const entries = await fsImpl.readdir(directory).catch(() => []);
    return entries.filter((name) => /^\d{4}-\d{2}-\d{2}\.jsonl\.gz$/u.test(name)).map((name) => name.slice(0, 10)).sort();
  }

  async function search({ goal = "", agentId = "", since = "", limit = 100 } = {}) {
    const results = [];
    for (const day of (await listDays()).reverse()) {
      if (since && day < since.slice(0, 10)) break;
      for (const record of (await readDay(day)).reverse()) {
        if (goal && record.goal !== goal) continue;
        if (agentId && record.targetAgentId !== agentId) continue;
        results.push(record);
        if (results.length >= limit) return results;
      }
    }
    return results;
  }

  async function expire(now, historyDays, { dryRun = false } = {}) {
    const cutoff = historyDay(now - historyDays * DAY_MS);
    const expired = (await listDays()).filter((day) => day < cutoff);
    if (!dryRun) for (const day of expired) await fsImpl.rm(dayPath(day), { force: true });
    return expired;
  }

  return { directory, append, readDay, findCase, findJob, search, listDays, expire };
}

/** Allocated bytes and file counts under the recovery root, by top-level area. */
export async function measureRecoveryStorage(root, { fsImpl = fs } = {}) {
  const areas = {};
  let bytes = 0;
  let files = 0;
  async function walk(directory, area) {
    let entries;
    try {
      entries = await fsImpl.readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const filename = path.join(directory, entry.name);
      const key = area || (entry.isDirectory() ? entry.name : "files");
      if (entry.isDirectory()) {
        await walk(filename, key);
        continue;
      }
      const stats = await fsImpl.lstat(filename).catch(() => null);
      if (!stats) continue;
      const allocated = Number.isFinite(stats.blocks) && stats.blocks > 0 ? stats.blocks * 512 : stats.size;
      areas[key] ??= { bytes: 0, files: 0 };
      areas[key].bytes += allocated;
      areas[key].files += 1;
      bytes += allocated;
      files += 1;
    }
  }
  await walk(root, "");
  return { bytes, files, areas };
}
