import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { createRecoveryStore } from "../lib/recovery/ww-recovery-store.mjs";

async function withStore(run) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "ww-recovery-store-"));
  const store = createRecoveryStore({ stateDir });
  await store.init();
  try {
    return await run(store, stateDir);
  } finally {
    await store.close();
    await fs.rm(stateDir, { recursive: true, force: true });
  }
}

test("recovery store persists agents, cases, jobs, inventory, and ordered events", async () => {
  await withStore(async (store, stateDir) => {
    await store.upsertAgent({ agentId: "wwra_alpha", hostname: "patient-01", bootId: "boot-a" });
    await store.writeInventory("wwra_alpha", { collectedAt: new Date().toISOString(), block: { devices: [] } });
    const caseRecord = await store.createCase({
      id: "wwc_storecase",
      targetAgentId: "wwra_alpha",
      goal: "Inspect disks",
    });
    const job = await store.createJob(caseRecord.id, {
      id: "wwj_storejob",
      steps: [{ id: "step_inventory", action: "inventory.collect" }],
    });
    await store.transitionJob(job.id, "leased", { leaseOwner: "session-a" });
    await store.transitionJob(job.id, "running");
    await Promise.all(Array.from({ length: 250 }, (_, index) => store.appendJobEvent(job.id, {
      type: "step.progress",
      stepId: "step_inventory",
      progress: index,
    })));
    await store.transitionJob(job.id, "succeeded", { result: { ok: true } });

    const events = await store.readCaseEvents(caseRecord.id);
    assert.deepEqual(events.map((event) => event.seq), Array.from({ length: events.length }, (_, index) => index + 1));
    assert.equal(store.getJob(job.id).state, "succeeded");
    assert.equal((await store.readInventory("wwra_alpha")).block.devices.length, 0);
    // The result is stored once, in job.json; the old result.json copy is gone.
    const persisted = JSON.parse(await fs.readFile(path.join(stateDir, "cases", caseRecord.id, "jobs", job.id, "job.json"), "utf8"));
    assert.equal(persisted.result.ok, true);
    assert.deepEqual((await fs.readdir(path.join(stateDir, "cases", caseRecord.id, "jobs", job.id))).sort(), ["job.json"]);
  });
});

test("recovery store deduplicates replayed agent events and records exact output", async () => {
  await withStore(async (store, stateDir) => {
    await store.upsertAgent({ agentId: "wwra_alpha", hostname: "patient" });
    const caseRecord = await store.createCase({ id: "wwc_replaycase", targetAgentId: "wwra_alpha" });
    const job = await store.createJob(caseRecord.id, {
      id: "wwj_replayjob",
      steps: [{ id: "step_exec", action: "command.exec" }],
    });
    const event = {
      type: "step.output",
      stepId: "step_exec",
      stream: "stdout",
      data: "exact output\n",
      encoding: "utf8",
      agentId: "wwra_alpha",
      bootId: "boot-a",
      agentSeq: 7,
    };
    const first = await store.appendJobEvent(job.id, event);
    const duplicate = await store.appendJobEvent(job.id, event);
    assert.equal(first.seq, duplicate.seq);
    const matching = (await store.readCaseEvents(caseRecord.id)).filter((candidate) => candidate.agentSeq === 7);
    assert.equal(matching.length, 1);
    const output = (await store.readJobEvents(job.id)).filter((candidate) => candidate.type === "step.output");
    assert.deepEqual(output.map((candidate) => candidate.data), ["exact output\n"]);
    await assert.rejects(fs.access(path.join(stateDir, "cases", caseRecord.id, "jobs", job.id, "stdout.log")));
  });
});

test("starting a second store cannot take an aged lock from a live owner", async () => {
  await withStore(async (_store, stateDir) => {
    const lockPath = path.join(stateDir, ".store.lock");
    const old = new Date(Date.now() - 120_000);
    await fs.utimes(lockPath, old, old);
    const contender = createRecoveryStore({ stateDir, lockTimeoutMs: 30 });
    await assert.rejects(contender.init(), { code: "ERR_WW_RECOVERY_STORE_LOCK" });
    assert.equal(JSON.parse(await fs.readFile(lockPath, "utf8")).pid, process.pid);
  });
});

test("restart opens metadata before indexing logs and deduplicates a replay on demand", async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "ww-recovery-lazy-replay-"));
  let journalReads = 0;
  const fsImpl = {
    ...fs,
    readFile(file, ...args) {
      if (String(file).endsWith("events.jsonl")) journalReads += 1;
      return fs.readFile(file, ...args);
    },
  };
  let store = createRecoveryStore({ stateDir, fsImpl });
  t.after(async () => {
    await store.close();
    await fs.rm(stateDir, { recursive: true, force: true });
  });
  await store.init();
  const recoveryCase = await store.createCase({ id: "wwc_lazyreplay", targetAgentId: "wwra_alpha" });
  const job = await store.createJob(recoveryCase.id, {
    id: "wwj_lazyreplay", steps: [{ id: "step_exec", action: "command.exec" }],
  });
  const input = { type: "step.output", stepId: "step_exec", stream: "stdout", data: "output", encoding: "utf8", agentId: "wwra_alpha", bootId: "boot-a", agentSeq: 1 };
  const original = await store.appendJobEvent(job.id, input);
  await store.close();

  journalReads = 0;
  store = createRecoveryStore({ stateDir, fsImpl });
  await store.init();
  assert.equal(store.getJob(job.id).id, job.id);
  assert.equal(journalReads, 0);
  assert.equal((await store.appendJobEvent(job.id, input)).seq, original.seq);
  assert.equal((await store.appendJobEvent(job.id, { ...input, agentSeq: 2 })).seq, original.seq + 1);
  assert.equal((await store.readJobEvents(job.id)).filter((event) => event.agentSeq === 1).length, 1);
});

test("recovery store recovers running jobs and partial artifacts after restart", async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "ww-recovery-restart-"));
  let store = createRecoveryStore({ stateDir });
  await store.init();
  try {
    await store.upsertAgent({ agentId: "wwra_alpha", hostname: "patient" });
    const caseRecord = await store.createCase({ id: "wwc_restartcase", targetAgentId: "wwra_alpha" });
    const job = await store.createJob(caseRecord.id, {
      id: "wwj_restartjob",
      steps: [{ id: "step_shell", action: "shell.exec" }],
    });
    await store.transitionJob(job.id, "leased");
    await store.transitionJob(job.id, "running");
    const artifact = await store.createArtifact({
      id: "wwa_partialartifact",
      caseId: caseRecord.id,
      jobId: job.id,
      kind: "user-upload",
      filename: "partial.bin",
    });
    const writer = await store.openArtifactWrite(artifact.id);
    writer.stream.end(Buffer.from("partial"));
    await once(writer.stream, "close");
    await store.close();

    store = createRecoveryStore({ stateDir });
    await store.init();
    const recovered = await store.recoverInterruptedState();
    assert.equal(recovered.length, 1);
    assert.equal(store.getJob(job.id).state, "interrupted");
    assert.equal(store.getArtifact(artifact.id).complete, false);
    assert.equal((await fs.stat(store.resolveArtifactPath(artifact.id, { partial: true }))).size, 7);
  } finally {
    await store.close();
    await fs.rm(stateDir, { recursive: true, force: true });
  }
});

test("recovery store rejects path traversal identifiers", async () => {
  await withStore(async (store) => {
    assert.throws(() => store.getAgent("../../etc/passwd"), /Invalid recovery agent id/);
    await assert.rejects(
      store.createCase({ id: "../outside", targetAgentId: "wwra_alpha" }),
      /Invalid recovery case id/,
    );
  });
});

test("recovery store retries a journal snapshot captured during an append", async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "ww-recovery-tail-race-"));
  let partialReadsRemaining = 0;
  let eventReadCount = 0;
  const fsImpl = {
    ...fs,
    async readFile(filename, ...args) {
      const raw = await fs.readFile(filename, ...args);
      if (partialReadsRemaining > 0 && String(filename).endsWith("events.jsonl")) {
        partialReadsRemaining -= 1;
        eventReadCount += 1;
        return raw.slice(0, -4);
      }
      if (String(filename).endsWith("events.jsonl")) eventReadCount += 1;
      return raw;
    },
  };
  const store = createRecoveryStore({ stateDir, fsImpl });
  await store.init();
  try {
    await store.upsertAgent({ agentId: "wwra_tailrace", hostname: "patient" });
    const caseRecord = await store.createCase({
      id: "wwc_tailrace",
      targetAgentId: "wwra_tailrace",
    });
    const job = await store.createJob(caseRecord.id, {
      id: "wwj_tailrace",
      steps: [{ id: "step_exec", action: "command.exec" }],
    });
    await store.appendJobEvent(job.id, {
      type: "step.output",
      stepId: "step_exec",
      stream: "stdout",
      data: "complete output",
      encoding: "utf8",
    });

    partialReadsRemaining = 1;
    eventReadCount = 0;
    const events = await store.readJobEvents(job.id);
    const outputEvent = events.find((event) => event.type === "step.output");
    assert.equal(outputEvent?.data, "complete output");
    assert.equal(eventReadCount, 2);
  } finally {
    await store.close();
    await fs.rm(stateDir, { recursive: true, force: true });
  }
});

test("recovery store still rejects a persistently truncated journal tail", async () => {
  await withStore(async (store, stateDir) => {
    await store.upsertAgent({ agentId: "wwra_torntail", hostname: "patient" });
    const caseRecord = await store.createCase({
      id: "wwc_torntail",
      targetAgentId: "wwra_torntail",
    });
    const job = await store.createJob(caseRecord.id, {
      id: "wwj_torntail",
      steps: [{ id: "step_exec", action: "command.exec" }],
    });
    await store.appendJobEvent(job.id, {
      type: "step.output",
      stepId: "step_exec",
      stream: "stdout",
      data: "must not be hidden",
      encoding: "utf8",
    });
    const eventPath = path.join(stateDir, "cases", caseRecord.id, "events.jsonl");
    const raw = await fs.readFile(eventPath, "utf8");
    await fs.writeFile(eventPath, raw.slice(0, -4), "utf8");

    await assert.rejects(
      store.readJobEvents(job.id),
      (error) => error?.code === "ERR_WW_RECOVERY_JOURNAL"
        && /Malformed recovery journal/.test(error.message),
    );
  });
});

test("compact checkpoints survive reopen and never revive old sessions or offline agents", async () => {
  await withStore(async (store, stateDir) => {
    const id = "wwra_beat";
    await store.upsertAgent({ agentId: id, sessionId: "one", lastSeenAt: "2026-01-01T00:00:00Z" });
    const snapshot = path.join(stateDir, "agents.json");
    const before = await fs.readFile(snapshot, "utf8");
    const stamp = "2026-01-01T00:00:05Z";
    await store.checkpointHeartbeat(id, "one", stamp);
    await store.checkpointHeartbeat(id, "old", "2026-01-01T00:00:07Z");
    assert.equal(await fs.readFile(snapshot, "utf8"), before);
    assert.equal(store.getAgent(id).lastSeenAt, stamp);
    const c = await store.createCase({ targetAgentId: id, goal: "match" });
    const j = await store.createJob(c.id, { steps: [{ id: "step_one", action: "inventory.collect" }] });
    assert.equal(store.listCases({ goal: "other" }).length, 0);
    assert.equal(store.listCases({ goal: "match" })[0].id, c.id);
    await store.close();
    const reopened = createRecoveryStore({ stateDir });
    await reopened.init();
    try {
      assert.equal(reopened.getAgent(id).lastSeenAt, stamp);
      assert.equal(reopened.listJobs(null, { state: "queued" })[0].id, j.id);
      await reopened.transitionJob(j.id, "leased");
      assert.deepEqual(reopened.listJobs(null, { state: "queued" }), []);
      await reopened.markAgentOffline(id);
      await reopened.checkpointHeartbeat(id, "one", stamp);
      assert.equal(reopened.getAgent(id).state, "offline");
    } finally { await reopened.close(); }
  });
});
