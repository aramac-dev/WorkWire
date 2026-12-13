import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { computeRecoveryRuntimeIdentity } from "../lib/recovery/ww-recovery-runtime-identity.mjs";
import { createRecoveryController } from "../lib/recovery/ww-recovery-controller.mjs";
import { createRecoveryAgent } from "../lib/recovery/ww-recovery-agent.mjs";
import { normalizeAgentHello } from "../lib/recovery/ww-recovery-protocol.mjs";

const libDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../lib");

test("recovery runtime identity follows the agent's import closure only", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ww-runtime-identity-"));
  try {
    await fs.cp(libDir, path.join(root, "lib"), { recursive: true });
    const source = await computeRecoveryRuntimeIdentity(libDir);
    const copy = await computeRecoveryRuntimeIdentity(path.join(root, "lib"));
    assert.match(source.hash, /^[0-9a-f]{64}$/u);
    assert.ok(source.files > 10);
    assert.deepEqual(copy, source);

    // A lib module the agent never imports does not change its identity.
    await fs.appendFile(path.join(root, "lib", "ww-mirror.mjs"), "\n// unrelated\n");
    assert.equal((await computeRecoveryRuntimeIdentity(path.join(root, "lib"))).hash, source.hash);

    // Any module the agent executes does.
    await fs.appendFile(path.join(root, "lib", "recovery", "ww-recovery-executor.mjs"), "\n// changed\n");
    assert.notEqual((await computeRecoveryRuntimeIdentity(path.join(root, "lib"))).hash, source.hash);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("agent hello carries its runtime identity and the controller never keeps a stale one", async () => {
  assert.equal(normalizeAgentHello({ runtime: { hash: "not-a-hash" } }).runtime, undefined);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ww-runtime-hello-"));
  const controller = createRecoveryController({
    config: { stateDir: path.join(root, "controller"), host: "127.0.0.1", port: 0, bootHost: "127.0.0.1", bootPort: 0, heartbeatMs: 100, staleAfterMs: 500, offlineAfterMs: 1_000 },
    autonomy: { start() {}, stop() {} },
  });
  const info = await controller.start();
  const collector = { collect: async () => ({ collectedAt: new Date().toISOString() }) };
  let agent = null;
  const start = async (bootId, runtimeIdentity) => {
    agent = createRecoveryAgent({
      controllerUrl: info.localUrl,
      identity: { agentId: "wwra_runtime_identity", bootId, stability: "test" },
      stateDir: path.join(root, "agent"),
      inventory: collector,
      reconnectDelays: [25],
      ...(runtimeIdentity ? { runtimeIdentity } : {}),
    });
    await agent.start();
    for (let attempt = 0; attempt < 200 && controller.getStore().getAgent("wwra_runtime_identity")?.bootId !== bootId; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return agent;
  };
  try {
    agent = await start("boot-current");
    const expected = await computeRecoveryRuntimeIdentity(libDir);
    assert.deepEqual(controller.getStore().getAgent("wwra_runtime_identity").runtime, expected);
    await agent.stop("test");
    agent = null;

    agent = await start("boot-legacy", async () => { throw new Error("unreadable runtime"); });
    assert.equal(controller.getStore().getAgent("wwra_runtime_identity").runtime, null);
  } finally {
    await agent?.stop("test");
    await controller.stop();
    await fs.rm(root, { recursive: true, force: true });
  }
});
