import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRecoveryStore } from "../lib/recovery/ww-recovery-store.mjs";
import { classifyCaseRetention, recoveryIdTime } from "../lib/recovery/ww-recovery-retention.mjs";
import { followJob } from "../lib/recovery/ww-recovery-cli.mjs";
import { createContinuityStore } from "../lib/continuity/store.mjs";

const DAY = 86_400_000;

async function withStore(run) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "ww-recovery-retention-"));
  let store = createRecoveryStore({ stateDir });
  await store.init();
  try {
    await run(store, stateDir, async () => {
      await store.close();
      store = createRecoveryStore({ stateDir });
      await store.init();
      return store;
    });
  } finally {
    await store.close();
    await fs.rm(stateDir, { recursive: true, force: true });
  }
}

async function finishedJob(store, { goal, state = "succeeded", lifecycle = "job", steps } = {}) {
  const caseRecord = await store.createCase({ targetAgentId: "wwra_target", goal, metadata: lifecycle ? { lifecycle } : {} });
  const job = await store.createJob(caseRecord.id, {
    steps: steps || [{ id: "exec_1", action: "command.exec", params: { argv: ["whoami"] } }],
    metadata: { namespace: "test", kind: "exec", fingerprint: `fp-${goal}` },
  });
  if (state === "queued") return { caseRecord, job };
  await store.transitionJob(job.id, "leased", { leaseOwner: "wwra_target" });
  await store.transitionJob(job.id, "running");
  await store.appendJobEvent(job.id, { type: "step.output", stepId: "exec_1", stream: "stdout", data: "out\n", encoding: "utf8" });
  if (state === "running") return { caseRecord, job };
  const ok = state === "succeeded";
  await store.transitionJob(job.id, state, {
    result: { ok, steps: [{ stepId: "exec_1", ok, result: { exitCode: ok ? 0 : 3, stderrTail: ok ? "" : "boom" } }] },
  });
  return { caseRecord, job };
}

test("a case created for one job settles with it and reopens on retry", async () => {
  await withStore(async (store) => {
    const { caseRecord, job } = await finishedJob(store, { goal: "settle", state: "failed" });
    assert.equal(store.getCase(caseRecord.id).state, "failed");
    await store.transitionJob(job.id, "queued", { leaseOwner: "", leaseSessionId: "", leaseExpiresAt: "" });
    assert.equal(store.getCase(caseRecord.id).state, "running");
    await store.transitionJob(job.id, "leased", { leaseOwner: "wwra_target" });
    await store.transitionJob(job.id, "running");
    await store.transitionJob(job.id, "succeeded", { result: { ok: true, steps: [] } });
    assert.equal(store.getCase(caseRecord.id).state, "completed");
    const events = await store.readCaseEvents(caseRecord.id);
    assert.deepEqual(events.filter((event) => event.type === "case.settled").map((event) => event.state), ["failed", "running", "completed"]);
    // Operator cases keep their own lifecycle.
    const operator = await finishedJob(store, { goal: "operator", lifecycle: "" });
    assert.equal(store.getCase(operator.caseRecord.id).state, "open");
  });
});

test("routine jobs write one journal and no duplicate result or output files", async () => {
  await withStore(async (store, stateDir) => {
    const { caseRecord, job } = await finishedJob(store, { goal: "lean" });
    const jobDirectory = path.join(stateDir, "cases", caseRecord.id, "jobs", job.id);
    assert.deepEqual(await fs.readdir(jobDirectory), ["job.json"]);
    const events = await store.readJobEvents(job.id);
    assert.ok(events.every((event) => event.jobId === job.id));
    assert.equal(events.find((event) => event.type === "step.output").data, "out\n");
    assert.equal(events.at(-1).type, "job.succeeded");
  });
});

test("retention archives settled cases after their window and protects live work", async () => {
  await withStore(async (store, stateDir, reopen) => {
    const routine = await finishedJob(store, { goal: "routine" });
    const failed = await finishedJob(store, { goal: "failure", state: "failed" });
    const legacy = await finishedJob(store, { goal: "legacy-open", lifecycle: "" });
    const queued = await finishedJob(store, { goal: "queued", state: "queued" });
    const running = await finishedJob(store, { goal: "running", state: "running" });
    const referenced = await store.createArtifact({ kind: "user-upload", filename: "kept.bin" });
    await store.completeArtifact(referenced.id);
    const consumer = await store.createCase({ targetAgentId: "wwra_target", goal: "consumer" });
    await store.createJob(consumer.id, { steps: [{ id: "put_1", action: "artifact.download", params: { artifactId: referenced.id, path: "/x" } }] });
    const stale = await store.createArtifact({ kind: "user-upload", filename: "stale.bin" });
    await store.completeArtifact(stale.id);
    await fs.writeFile(path.join(stateDir, "agents.json.1.dead.tmp"), "{}");
    const old = new Date(Date.now() - 2 * 3_600_000);
    await fs.utimes(path.join(stateDir, "agents.json.1.dead.tmp"), old, old);

    // Within the detail window nothing settled is touched.
    const early = await store.applyRetention({ now: Date.now() + 60_000 });
    assert.equal(early.cases.archived, 0);
    assert.equal(early.strayFilesRemoved, 1, "an hour-old temporary file is abandoned");
    assert.ok(store.getCase(routine.caseRecord.id));

    const dry = await store.applyRetention({ dryRun: true, now: Date.now() + 2 * DAY });
    assert.equal(dry.cases.archived, 2);
    assert.equal(dry.uploadsRemoved, 1);
    assert.ok(dry.bytesFreed > 0);
    assert.ok(store.getCase(routine.caseRecord.id), "a dry run changes nothing");

    const report = await store.applyRetention({ now: Date.now() + 2 * DAY });
    assert.equal(report.cases.archived, 2);
    assert.equal(report.jobsArchived, 2);
    assert.equal(store.getCase(routine.caseRecord.id), null);
    assert.equal(store.getCase(legacy.caseRecord.id), null);
    assert.ok(store.getCase(failed.caseRecord.id), "failures keep detail for two weeks");
    assert.ok(store.getJob(queued.job.id), "queued jobs are never archived");
    assert.ok(store.getJob(running.job.id), "running jobs are never archived");
    assert.ok(store.getArtifact(referenced.id), "an upload a live job names stays");
    assert.equal(store.getArtifact(stale.id), null);
    await assert.rejects(fs.access(path.join(stateDir, "cases", routine.caseRecord.id)));

    const archivedJob = await store.getArchivedJob(routine.job.id);
    assert.equal(archivedJob.state, "succeeded");
    assert.equal(archivedJob.archived, true);
    assert.equal(archivedJob.caseId, routine.caseRecord.id);
    assert.equal(archivedJob.metadata.fingerprint, "fp-routine");
    assert.deepEqual(archivedJob.steps, [{ id: "exec_1", ok: true, exit: 0 }]);
    assert.equal((await store.getArchivedCase(routine.caseRecord.id)).goal, "routine");
    assert.equal((await store.searchHistory({ goal: "legacy-open" })).length, 1);

    const later = await store.applyRetention({ now: Date.now() + 15 * DAY });
    assert.equal(later.cases.archived, 1);
    const failedJob = await store.getArchivedJob(failed.job.id);
    assert.deepEqual(failedJob.steps, [{ id: "exec_1", ok: false, exit: 3, stderr: "boom" }]);

    const reopened = await reopen();
    assert.equal(reopened.getCase(routine.caseRecord.id), null);
    assert.ok(reopened.getJob(queued.job.id));
    assert.equal((await reopened.getArchivedJob(routine.job.id)).state, "succeeded");
    const stats = await reopened.getStorageStats({ refresh: true });
    assert.equal(stats.cases, 3);
    assert.ok(stats.areas.history.bytes > 0);

    const expired = await reopened.applyRetention({ now: Date.now() + 400 * DAY });
    assert.ok(expired.historyDaysExpired >= 1);
    assert.equal(await reopened.getArchivedJob(routine.job.id), null);
  });
});

test("retention rules: active cases are never settled and IDs carry their creation day", () => {
  const now = Date.now();
  assert.equal(classifyCaseRetention({ state: "running" }, [], now).settled, false);
  assert.equal(classifyCaseRetention({ state: "open" }, [{ state: "interrupted" }], now).settled, false);
  const settled = classifyCaseRetention({ state: "open", updatedAt: new Date(now).toISOString() }, [{ state: "succeeded" }], now);
  assert.equal(settled.dueAt, now + DAY);
  assert.equal(new Date(recoveryIdTime("wwj_00mxlakblo8m-NBgx_SsOA")).toISOString(), "2026-12-13T03:36:01.212Z");
});

test("following a job rides out an interruption the controller reconciles", async () => {
  const states = ["running", "interrupted", "interrupted", "succeeded"];
  let reads = 0;
  let creations = 0;
  const client = {
    async getJob() {
      reads += 1;
      if (reads === 2) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
      const state = states.shift() || "succeeded";
      return { job: { id: "wwj_x", state, result: state === "succeeded" ? { ok: true, steps: [] } : undefined }, events: [] };
    },
    async createJob() { creations += 1; },
  };
  const sink = { write() {} };
  const processImpl = { exitCode: undefined };
  const job = await followJob(client, "wwj_x", { stdout: sink, stderr: sink, pollMs: 1, reconcileMs: 5_000, processImpl });
  assert.equal(job.state, "succeeded");
  assert.equal(processImpl.exitCode, 0);
  assert.equal(creations, 0);

  let clock = 0;
  const stuck = { async getJob() { clock += 1_000; return { job: { id: "wwj_y", state: "interrupted" }, events: [] }; } };
  const stuckProcess = { exitCode: undefined };
  const result = await followJob(stuck, "wwj_y", { stdout: sink, stderr: sink, pollMs: 1, reconcileMs: 3_000, processImpl: stuckProcess, now: () => clock });
  assert.equal(result.state, "interrupted");
  assert.equal(stuckProcess.exitCode, 5);

  const missing = { async getJob() { throw Object.assign(new Error("not found"), { status: 404 }); } };
  await assert.rejects(followJob(missing, "wwj_z", { stdout: sink, stderr: sink, pollMs: 1, reconcileMs: 3_000, processImpl: {} }), /not found/);
});

test("continuity compaction bounds inventories and drops colliding legacy case records", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ww-continuity-retention-"));
  try {
    const store = createContinuityStore({ root });
    await store.init();
    const base = Date.now() - 40 * DAY;
    for (let index = 0; index < 25; index += 1) {
      await store.ingestInventory("wwra_inv", {
        collectedAt: new Date(base + index * 2 * DAY).toISOString(), hostname: "inv", block: { devices: [] },
      });
    }
    await store.ingestCaseEvent({ id: "recovery:5", timestamp: new Date().toISOString(), caseId: "wwc_legacy", agentId: "wwra_inv", event: { type: "job.failed" } });
    await store.ingestCaseEvent({ id: "recovery:wwc_new:5", timestamp: new Date().toISOString(), caseId: "wwc_new", agentId: "wwra_inv", event: { type: "job.failed" } });
    const stats = await store.compact({ retention: {} });
    assert.ok(stats.dropped >= 16, `dropped ${stats.dropped}`);
    const kept = await store.search({ type: "inventory", limit: 100 });
    assert.ok(kept.length >= 1 && kept.length <= 10, `kept ${kept.length}`);
    const cases = await store.search({ type: "case.event", limit: 10 });
    assert.deepEqual(cases.map((record) => record.id), ["recovery:wwc_new:5"]);
    await store.close();
    const reopened = createContinuityStore({ root });
    await reopened.init();
    assert.equal((await reopened.search({ type: "inventory", limit: 100 })).length, kept.length);
    await reopened.close();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
