#!/usr/bin/env node
// Managed HINOKI entry point. Reuse the WorkWire clients and controller queue.
import path from "node:path";
import os from "node:os";
import fs from "node:fs/promises";
import { spawnSync } from "node:child_process";

const [command = "status", ...args] = process.argv.slice(2);
const help = `hk-pair status                  compact JSON, no job or inventory refresh
hk-pair doctor                  full release and identity checks
hk-pair hash PATH ...           1–128 Sakura WorkWire-relative paths in order, no job
hk-pair exec PROGRAM [ARG ...]  one Sakura SYSTEM job, argv preserved
hk-pair ps [FILE]               PowerShell from file or stdin, one SYSTEM job
hk-pair links [install|restart] keyboard, mouse, clipboard, audio and volume links
hk-pair prune [--apply]         recovery retention plan (dry run) or apply it now
Use Portal/ for shared files. Jobs use the controller queue and a 120s timeout.
Allow up to 120s for controller requests on ps and exec under load.
Batch related observations in one ps invocation. No retries of mutations.
exec/ps follow through brief outages; exit 5 means read the job before retrying.
Read ~/WorkWire/docs/AGENT-OPERATIONS.md before operating the fleet.`;
const root = path.join(os.homedir(), "WorkWire");
const localId = "t8K6zAc6chbIa3srdlFEeQ";
const peerId = "RQn5hi_GTBHwvC6bQmmTYg";
const systemId = "wwra_xCR5XgqeHAd2RkAzsp81bWPo";
const rootId = "wwra_AQwelJu3cxhVk0h1GXvmbaCf";
const mac = "18:03:73:2e:3f:42";

async function main() {
  if (["--help", "-h", "help"].includes(command)) return console.log(help);
  if (command === "links") return (await import("../lib/ww-links.mjs")).runLinks(args);
  if (!["status", "doctor", "exec", "ps", "hash", "prune"].includes(command)
    || (command === "ps" && args.length > 1) || (command === "exec" && !args.length)
    || (command === "prune" && args.some((arg) => !["--apply", "--dry-run"].includes(arg)))
    || (command === "hash" && (!args.length || args.length > 128))) throw new Error(help);
  for (const key of Object.keys(process.env)) if (key.startsWith("WW_")) delete process.env[key];
  Object.assign(process.env, {
    WW_PORTAL_PATH: root, WW_HOME_DIR: path.join(root, ".workwire"),
    WW_CONFIG_DIR: path.join(root, ".workwire", "config"),
  });
  if (command === "doctor") {
    const result = spawnSync(process.execPath, [path.join(root, "scripts/ww-fleet-doctor.mjs"),
      "--managed", "--json", "--expect-root-agent", rootId, "--expect-system-agent", systemId], { stdio: "inherit" });
    process.exitCode = result.status ?? 1;
    return;
  }
  const [{ loadWwConfig }, { loadRecoveryConfig }, { createRecoveryClient }] = await Promise.all([
    import("../lib/ww-config-store.mjs"), import("../lib/recovery/ww-recovery-config.mjs"),
    import("../lib/recovery/ww-recovery-client.mjs"),
  ]);
  const [{ service, peer }, cfg] = await Promise.all([loadWwConfig({ persistNormalized: false }), loadRecoveryConfig()]);
  if (service.machineId !== localId || peer.machineId !== peerId || !peer.token || service.token !== peer.token) {
    throw new Error("Managed pairing mismatch.");
  }
  const controller = createRecoveryClient({ url: "http://127.0.0.1:" + cfg.port, token: cfg.token, timeoutMs: ["ps", "exec"].includes(command) ? 120000 : 4000 });
  if (command === "prune") {
    const report = await controller.runRetention({ dryRun: !args.includes("--apply") });
    const storage = await controller.getStorage({ refresh: args.includes("--apply"), timeoutMs: 120_000 });
    console.log(JSON.stringify({ ...report, storage: recoverySummary(storage) }));
    return;
  }
  const agents = await controller.listAgents({ online: true });
  const system = agents.find(a => a.agentId === systemId && a.connected);
  const local = agents.find(a => a.agentId === rootId && a.connected);
  const verified = Boolean(system?.addresses?.some(a => a.mac?.toLowerCase() === mac && a.address === system.remoteAddress));
  if (command === "exec" || command === "ps") {
    if (!verified) throw new Error("No online Sakura agent with matching LAN identity.");
    if (command === "ps" && args.length && args[0].startsWith("--")) throw new Error(help);
    const { runRecoveryCli } = await import("../lib/recovery/ww-recovery-cli.mjs");
    const argv = command === "exec" ? ["exec", systemId, "--", ...args]
      : ["shell", systemId, ...(args.length ? ["--file", args[0]] : ["--stdin"])];
    await runRecoveryCli({ argv, createClientImpl: () => controller });
    return;
  }
  const { createRemoteWwClient } = await import("../lib/ww-client.mjs");
  const remote = createRemoteWwClient({ ...peer, localMachineId: localId });
  const here = createRemoteWwClient({ ...service, host: "127.0.0.1", localMachineId: localId, localService: true });
  const info = await remote.getInfo({ timeoutMs: 4000 }).catch(() => null);
  const paired = verified && system.remoteAddress === peer.host && info?.machineId === peerId;
  if (command === "hash") {
    if (!paired || info.capabilities?.portalSha256 !== 1 || info.rootPath !== peer.remotePath) {
      throw new Error("Sakura file plane or portal identity unavailable.");
    }
    console.log(JSON.stringify(await remote.hashFiles(args)));
    return;
  }
  const { computeRecoveryRuntimeIdentity } = await import("../lib/recovery/ww-recovery-runtime-identity.mjs");
  const { linksStatus } = await import("../lib/ww-links.mjs");
  const [self, mirror, disk, backup, runtime, storage, links] = await Promise.all([
    here.getInfo().catch(() => null), paired ? remote.getMirrorStatus().catch(() => null) : null,
    fs.statfs(root), fs.readFile(path.join(os.homedir(), ".local/state/aramac/backup.json"), "utf8")
      .then(raw => JSON.parse(raw).repos.disk).catch(() => null),
    computeRecoveryRuntimeIdentity(path.join(root, "lib")),
    controller.getStorage({ timeoutMs: 30_000 }).catch(() => null), linksStatus().catch(() => null),
  ]);
  const version = self?.versions?.app;
  const same = Boolean(paired && version && self.machineId === localId && info.versions.app === version);
  const age = mirror?.lastCompletedAt ? Math.round((Date.now() - Date.parse(mirror.lastCompletedAt)) / 1000) : null;
  const agentsCurrent = Boolean(local?.runtime?.hash === runtime.hash && system?.runtime?.hash === runtime.hash);
  const ok = Boolean(local && same && agentsCurrent && mirror?.connected && !mirror.error && age !== null && Math.abs(age) < 120);
  console.log(JSON.stringify({ ok, hinoki: Boolean(local), sakura: verified ? system.remoteAddress : null,
    sameRelease: same, version, agentsCurrent, mirrorAgeSec: age, snapshot: mirror?.snapshotSupported ?? false,
    heldNames: mirror?.heldCount ?? 0, links,
    homeFreeGiB: Math.floor(disk.bavail * disk.bsize / 2 ** 30),
    backupAgeHours: backup?.last_success ? Math.floor((Date.now()/1000 - backup.last_success)/3600) : null,
    backupError: backup ? Boolean(backup.last_error) : null,
    recovery: recoverySummary(storage) }));
  if (!ok) process.exitCode = 1;
}
function recoverySummary(storage) {
  if (!storage) return null;
  const mib = (bytes) => Math.round((bytes || 0) / 2 ** 20);
  const area = (name) => mib(storage.areas?.[name]?.bytes);
  return { MiB: mib(storage.bytes), cases: storage.cases, casesLastDay: storage.casesLastDay, jobs: storage.jobs,
    queuedJobs: storage.queuedJobs, uploads: storage.artifacts, historyDays: storage.historyDays,
    areasMiB: { cases: area("cases"), uploads: area("uploads"), history: area("history"), boot: area("boot"),
      interactive: area("interactive"), continuity: area("next-stage") },
    measuredAt: storage.measuredAt, lastRetention: storage.lastRetention };
}

main().catch(error => { console.error("hk-pair", error.code || error.message); process.exitCode = 1; });
