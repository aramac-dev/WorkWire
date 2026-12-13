import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  buildMirrorConflictPath,
  createWwMirror,
  isMirrorLeader,
  planMirrorActions,
  planWindowsPairActions,
  scanLocalMirrorTree,
  scanRemoteMirrorTree,
} from "../lib/ww-mirror.mjs";
import { createWwService } from "../lib/ww-service.mjs";
import { createRemoteWwClient } from "../lib/ww-client.mjs";

function record(kind, size = 0, mtimeMs = 0) {
  return { kind, size, mtimeMs };
}

async function withTempDir(run) {
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "ww-mirror-"));
  try {
    return await run(baseDir);
  } finally {
    await fs.rm(baseDir, { recursive: true, force: true });
  }
}

test("ww mirror scans only canonical user content", async (context) => {
  await withTempDir(async (rootPath) => {
    await fs.mkdir(path.join(rootPath, "docs"), { recursive: true });
    await fs.writeFile(path.join(rootPath, "docs", "kept.txt"), "kept\n");
    await fs.writeFile(path.join(rootPath, "docs", ".ww-upload-1-partial.tmp"), "partial");
    await fs.mkdir(path.join(rootPath, ".ww-headroom-123-test"), { recursive: true });
    await fs.writeFile(path.join(rootPath, ".ww-headroom-123-test", "ignored.zero"), "ignored\n");
    for (const internalName of [".workwire", ".codex", ".git", "dist", "link", "node_modules", "runtime"]) {
      await fs.mkdir(path.join(rootPath, internalName), { recursive: true });
      await fs.writeFile(path.join(rootPath, internalName, "ignored.txt"), "ignored\n");
    }
    try {
      await fs.symlink(path.join(rootPath, "docs", "kept.txt"), path.join(rootPath, "shortcut"));
    } catch (error) {
      if (error?.code === "EPERM" || error?.code === "EACCES") {
        context.skip("symlink creation is unavailable");
        return;
      }
      throw error;
    }

    const records = await scanLocalMirrorTree(rootPath);
    assert.deepEqual([...records.keys()], ["docs", "docs/kept.txt"]);
  });
});

test("ww mirror plans deterministic copies, deletions, and conflicts", () => {
  const fresh = planMirrorActions({
    local: new Map([["new.txt", record("file", 3, 10)]]),
    remote: new Map(),
  });
  assert.deepEqual(fresh, [{
    type: "copy",
    from: "local",
    path: "new.txt",
    record: record("file", 3, 10),
  }]);

  const deleted = planMirrorActions({
    local: new Map([["gone.txt", record("file", 3, 10)]]),
    remote: new Map(),
    previousLocal: new Map([["gone.txt", record("file", 3, 10)]]),
    previousRemote: new Map([["gone.txt", record("file", 3, 10)]]),
  });
  assert.deepEqual(deleted, [{ type: "delete", path: "gone.txt" }]);

  const conflict = planMirrorActions({
    local: new Map([["shared.txt", record("file", 5, 20)]]),
    remote: new Map([["shared.txt", record("file", 6, 30)]]),
    previousLocal: new Map([["shared.txt", record("file", 4, 10)]]),
    previousRemote: new Map([["shared.txt", record("file", 4, 10)]]),
    machineId: "machine-a",
    peerMachineId: "machine-b",
  });
  assert.equal(conflict.length, 1);
  assert.equal(conflict[0].from, "remote");
  assert.equal(conflict[0].conflict, true);
  assert.equal(conflict[0].record.mtimeMs, 30);
});

test("ww mirror elects one stable leader and creates deterministic conflict names", () => {
  assert.equal(isMirrorLeader("a-machine", "b-machine"), true);
  assert.equal(isMirrorLeader("b-machine", "a-machine"), false);
  assert.equal(isMirrorLeader("", "b-machine"), true);
  assert.equal(
    buildMirrorConflictPath("docs/report.txt", "b-machine", record("file", 5, 1234)),
    buildMirrorConflictPath("docs/report.txt", "b-machine", record("file", 5, 1234)),
  );
  assert.match(
    buildMirrorConflictPath("docs/report.txt", "b-machine", record("file", 5, 1234)),
    /^docs\/report \(WW conflict [a-f0-9]{8}-1234\)\.txt$/,
  );
});

test("ww mirror pauses while file-plane activity is not quiescent", async () => {
  await withTempDir(async (rootPath) => {
    let ready = false;
    let clientCreations = 0;
    const mirror = createWwMirror({
      rootPath,
      statePath: path.join(rootPath, "state.json"),
      peer: { host: "sakura", machineId: "b-machine", token: "mirror-token" },
      machineId: "a-machine",
      expectedRemoteRootPath: "C:\\Users\\Sakura\\WorkWire",
      intervalMs: 60_000,
      isReadyToSync: () => ready,
      clientFactory() {
        clientCreations += 1;
        return {
          async connectForUpdate() {
            return { machineId: "b-machine", rootPath: "C:\\Users\\Sakura\\WorkWire" };
          },
          async listDirectory() { return { items: [] }; },
        };
      },
    });

    await mirror.syncNow();
    assert.equal(mirror.getStatus().role, "paused");
    assert.equal(clientCreations, 0);
    ready = true;
    await mirror.syncNow();
    const status = mirror.getStatus();
    assert.equal(status.role, "leader");
    assert.equal(status.completedCycles, 1);
    assert.match(status.instanceId, /^[a-f0-9]{16}$/u);
    assert.match(status.lastStartedAt, /^\d{4}-\d{2}-\d{2}T/u);
    assert.match(status.lastCompletedAt, /^\d{4}-\d{2}-\d{2}T/u);
    assert.equal(status.running, false);
    assert.equal(clientCreations, 1);
    await mirror.stop();
  });
});

test("ww mirror scans Windows peer paths with the peer path flavor", async () => {
  const rootPath = "C:\\Users\\Sakura\\WorkWire";
  const docsPath = `${rootPath}\\docs`;
  const requested = [];
  const records = await scanRemoteMirrorTree({
    async listDirectory({ path: requestedPath }) {
      requested.push(requestedPath);
      return requestedPath === rootPath
        ? { items: [
          { name: "docs", path: docsPath, kind: "directory", size: 0, mtimeMs: 10 },
          {
            name: ".ww-headroom-123-test",
            path: `${rootPath}\\.ww-headroom-123-test`,
            kind: "directory",
            size: 0,
            mtimeMs: 10,
          },
        ] }
        : { items: [{ name: "note.txt", path: `${docsPath}\\note.txt`, kind: "file", size: 4, mtimeMs: 20 }] };
    },
  }, rootPath);

  assert.deepEqual(requested, [rootPath, docsPath]);
  assert.deepEqual([...records.keys()], ["docs", "docs/note.txt"]);
});

test("ww mirror writes Windows peer paths and compares their roots case-insensitively", async () => {
  await withTempDir(async (baseDir) => {
    const localRoot = path.join(baseDir, "local");
    await fs.mkdir(localRoot, { recursive: true });
    await fs.writeFile(path.join(localRoot, "payload.txt"), "safe\n");
    const uploadedPaths = [];
    const listedPaths = [];
    const remoteRoot = "C:\\Users\\Sakura\\WorkWire";
    const mirror = createWwMirror({
      rootPath: localRoot,
      statePath: path.join(baseDir, "state", "mirror.json"),
      peer: { host: "sakura", machineId: "b-machine", token: "mirror-token" },
      machineId: "a-machine",
      expectedRemoteRootPath: "c:\\users\\sakura\\workwire\\",
      intervalMs: 60_000,
      clientFactory() {
        return {
          async connectForUpdate() {
            return { machineId: "b-machine", rootPath: remoteRoot };
          },
          async listDirectory({ path: requestedPath }) {
            listedPaths.push(requestedPath);
            return { items: [] };
          },
          async stat() { return null; },
          async uploadFileStream(targetPath, readable) {
            uploadedPaths.push(targetPath);
            for await (const _chunk of readable) {}
          },
        };
      },
    });

    await mirror.syncNow();
    assert.equal(mirror.getStatus().error, "");
    assert.deepEqual(uploadedPaths, [`${remoteRoot}\\payload.txt`]);
    assert.deepEqual(listedPaths, [remoteRoot, remoteRoot]);
  });
});

test("ww mirror does not repeat full verification scans for a clean cycle", async () => {
  await withTempDir(async (baseDir) => {
    const localRoot = path.join(baseDir, "local");
    const statePath = path.join(baseDir, "mirror-state.json");
    const remoteRoot = "C:\\Users\\Sakura\\WorkWire";
    await fs.mkdir(localRoot, { recursive: true });
    await fs.writeFile(path.join(localRoot, "stable.txt"), "stable\n");
    const localStats = await fs.stat(path.join(localRoot, "stable.txt"));
    let listCalls = 0;

    const mirror = createWwMirror({
      rootPath: localRoot,
      statePath,
      peer: { host: "sakura", machineId: "b-machine", token: "mirror-token" },
      machineId: "a-machine",
      expectedRemoteRootPath: remoteRoot,
      intervalMs: 60_000,
      clientFactory() {
        return {
          async connectForUpdate() {
            return { machineId: "b-machine", rootPath: remoteRoot };
          },
          async listDirectory({ path: requestedPath }) {
            listCalls += 1;
            return requestedPath === remoteRoot
              ? {
                items: [{
                  name: "stable.txt",
                  path: `${remoteRoot}\\stable.txt`,
                  kind: "file",
                  size: localStats.size,
                  mtimeMs: Math.round(localStats.mtimeMs),
                }],
              }
              : { items: [] };
          },
        };
      },
    });

    try {
      await mirror.syncNow();
      assert.equal(listCalls, 1);
      await mirror.syncNow();
      assert.equal(listCalls, 2);
    } finally {
      await mirror.stop();
    }
  });
});

test("ww mirror backs off clean cycles while retaining the active interval", async () => {
  await withTempDir(async (baseDir) => {
    const localRoot = path.join(baseDir, "local");
    const remoteRoot = "C:\\Users\\Sakura\\WorkWire";
    await fs.mkdir(localRoot, { recursive: true });
    await fs.writeFile(path.join(localRoot, "stable.txt"), "stable\n");
    const localStats = await fs.stat(path.join(localRoot, "stable.txt"));
    const scheduled = [];
    const mirror = createWwMirror({
      rootPath: localRoot,
      statePath: path.join(baseDir, "mirror-state.json"),
      peer: { host: "sakura", machineId: "b-machine", token: "mirror-token" },
      machineId: "a-machine",
      intervalMs: 1_500,
      idleIntervalMs: 5_000,
      expectedRemoteRootPath: remoteRoot,
      clientFactory() {
        return {
          async connectForUpdate() {
            return { machineId: "b-machine", rootPath: remoteRoot };
          },
          async listDirectory({ path: requestedPath }) {
            return requestedPath === remoteRoot
              ? {
                items: [{
                  name: "stable.txt",
                  path: `${remoteRoot}\\stable.txt`,
                  kind: "file",
                  size: localStats.size,
                  mtimeMs: Math.round(localStats.mtimeMs),
                }],
              }
              : { items: [] };
          },
        };
      },
      setTimeoutImpl(callback, delayMs) {
        scheduled.push({ callback, delayMs });
        return { unref() {} };
      },
      clearTimeoutImpl() {},
    });

    try {
      mirror.start();
      // The cycle performs real filesystem I/O; bound the wait by time rather
      // than event-loop ticks so a loaded full-suite run cannot starve it.
      const deadline = Date.now() + 5_000;
      while (mirror.getStatus().completedCycles < 1 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.equal(mirror.getStatus().completedCycles, 1);
      assert.equal(scheduled[0]?.delayMs, 5_000);
    } finally {
      await mirror.stop();
    }
  });
});

test("ww mirror follows a refreshed peer route and preserves simultaneous edits", async () => {
  await withTempDir(async (baseDir) => {
    const localRoot = path.join(baseDir, "local");
    const remoteRoot = path.join(baseDir, "remote");
    const statePath = path.join(baseDir, "state", "mirror.json");
    await fs.mkdir(localRoot, { recursive: true });
    await fs.mkdir(remoteRoot, { recursive: true });
    await fs.writeFile(path.join(localRoot, "shared.txt"), "initial\n");

    const service = createWwService({
      host: "127.0.0.1",
      port: 0,
      machineId: "b-machine",
      token: "mirror-token",
      name: "Mirror Peer",
      rootPath: remoteRoot,
    });
    const serviceInfo = await service.start();
    let activePeer = {
      host: "127.0.0.1",
      port: 1,
      machineId: "b-machine",
      token: "mirror-token",
    };
    const mirror = createWwMirror({
      rootPath: localRoot,
      statePath,
      peer: activePeer,
      getPeer: () => activePeer,
      machineId: "a-machine",
      expectedRemoteRootPath: remoteRoot,
      intervalMs: 60_000,
    });

    try {
      await mirror.syncNow();
      assert.match(mirror.getStatus().error, /fetch failed|connect/i);

      activePeer = {
        ...activePeer,
        port: serviceInfo.port,
      };
      await mirror.syncNow();
      assert.equal(await fs.readFile(path.join(remoteRoot, "shared.txt"), "utf8"), "initial\n");
      assert.equal(mirror.getStatus().connected, true);
      assert.equal(mirror.getStatus().role, "leader");

      const baseTime = Date.now() + 5_000;
      await fs.writeFile(path.join(localRoot, "shared.txt"), "local winner\n");
      await fs.utimes(path.join(localRoot, "shared.txt"), baseTime / 1_000, (baseTime + 2_000) / 1_000);
      await fs.writeFile(path.join(remoteRoot, "shared.txt"), "remote preserved\n");
      await fs.utimes(path.join(remoteRoot, "shared.txt"), baseTime / 1_000, (baseTime + 1_000) / 1_000);
      const remoteRecord = await fs.stat(path.join(remoteRoot, "shared.txt"));
      const conflictRelativePath = buildMirrorConflictPath(
        "shared.txt",
        "b-machine",
        record("file", remoteRecord.size, remoteRecord.mtimeMs),
      );

      await mirror.syncNow();
      assert.equal(await fs.readFile(path.join(localRoot, "shared.txt"), "utf8"), "local winner\n");
      assert.equal(await fs.readFile(path.join(remoteRoot, "shared.txt"), "utf8"), "local winner\n");
      assert.equal(await fs.readFile(path.join(remoteRoot, conflictRelativePath), "utf8"), "remote preserved\n");

      await mirror.syncNow();
      assert.equal(await fs.readFile(path.join(localRoot, conflictRelativePath), "utf8"), "remote preserved\n");

      await fs.rm(path.join(localRoot, "shared.txt"));
      await mirror.syncNow();
      await assert.rejects(fs.access(path.join(remoteRoot, "shared.txt")));

      if (process.platform !== "win32") assert.equal((await fs.stat(statePath)).mode & 0o777, 0o600);
    } finally {
      await mirror.stop();
      await service.stop();
    }
  });
});

test("ww mirror keeps the permanent update channel alive across app-version mismatch", async () => {
  await withTempDir(async (baseDir) => {
    const localRoot = path.join(baseDir, "local");
    const remoteRoot = path.join(baseDir, "remote");
    await fs.mkdir(localRoot, { recursive: true });
    await fs.mkdir(remoteRoot, { recursive: true });
    await fs.writeFile(path.join(localRoot, "new-runtime.mjs"), "export const updated = true;\n");

    const service = createWwService({
      host: "127.0.0.1",
      port: 0,
      machineId: "b-machine",
      token: "update-token",
      name: "Older App Peer",
      rootPath: remoteRoot,
    });
    const serviceInfo = await service.start();
    let strictConnectCalled = false;
    const mirror = createWwMirror({
      rootPath: localRoot,
      statePath: path.join(baseDir, "state", "mirror.json"),
      peer: {
        host: "127.0.0.1",
        port: serviceInfo.port,
        machineId: "b-machine",
        token: "update-token",
      },
      machineId: "a-machine",
      expectedRemoteRootPath: remoteRoot,
      intervalMs: 60_000,
      clientFactory(peer) {
        const client = createRemoteWwClient(peer);
        return {
          ...client,
          async connect() {
            strictConnectCalled = true;
            throw new Error("The desktop app versions differ.");
          },
        };
      },
    });

    try {
      await mirror.syncNow();
      assert.equal(strictConnectCalled, false);
      assert.equal(
        await fs.readFile(path.join(remoteRoot, "new-runtime.mjs"), "utf8"),
        "export const updated = true;\n",
      );
      assert.equal(mirror.getStatus().connected, true);
    } finally {
      await mirror.stop();
      await service.stop();
    }
  });
});

test("ww mirror skips a file that vanishes mid-copy without failing the cycle or relinking", async () => {
  await withTempDir(async (baseDir) => {
    const localRoot = path.join(baseDir, "local");
    await fs.mkdir(path.join(localRoot, "requests"), { recursive: true });
    await fs.writeFile(path.join(localRoot, "keep.txt"), "keep\n");
    await fs.writeFile(path.join(localRoot, "requests", "a1b2c3d4e5f6.json"), "{}\n");
    const uploadedPaths = [];
    const logs = [];
    let connects = 0;
    const remoteRoot = "C:\\Users\\Sakura\\WorkWire";
    const mirror = createWwMirror({
      rootPath: localRoot,
      statePath: path.join(baseDir, "state", "mirror.json"),
      peer: { host: "sakura", machineId: "b-machine", token: "mirror-token" },
      machineId: "a-machine",
      expectedRemoteRootPath: remoteRoot,
      intervalMs: 60_000,
      log: (line) => logs.push(line),
      clientFactory() {
        return {
          async connectForUpdate() {
            connects += 1;
            return { machineId: "b-machine", rootPath: remoteRoot };
          },
          async listDirectory() { return { items: [] }; },
          async stat() { return null; },
          async createDirectory() {},
          async uploadFileStream(targetPath, readable) {
            if (targetPath.endsWith(".json")) {
              // The app deleted its request file between the scan and the copy.
              readable.destroy();
              throw Object.assign(new Error("ENOENT: no such file or directory, open 'a1b2c3d4e5f6.json'"), { code: "ENOENT" });
            }
            uploadedPaths.push(targetPath);
            for await (const _chunk of readable) {}
          },
        };
      },
    });
    try {
      await mirror.syncNow();
      assert.equal(mirror.getStatus().error, "");
      assert.equal(mirror.getStatus().completedCycles, 1);
      assert.deepEqual(uploadedPaths, [`${remoteRoot}\\keep.txt`]);
      assert.ok(logs.some((line) => /skipped 1 path that vanished mid-copy/u.test(line)));
      assert.equal(logs.filter((line) => /mirror linked/u.test(line)).length, 1);
      assert.equal(connects, 1);
    } finally {
      await mirror.stop();
    }
  });
});

test("ww mirror announces a link once while a cycle keeps failing the same way", async () => {
  await withTempDir(async (baseDir) => {
    const localRoot = path.join(baseDir, "local");
    await fs.mkdir(localRoot, { recursive: true });
    const logs = [];
    const remoteRoot = "/home/hinoki/WorkWire";
    const mirror = createWwMirror({
      rootPath: localRoot,
      statePath: path.join(baseDir, "state", "mirror.json"),
      peer: { host: "hinoki", machineId: "b-machine", token: "mirror-token" },
      machineId: "a-machine",
      expectedRemoteRootPath: remoteRoot,
      intervalMs: 60_000,
      log: (line) => logs.push(line),
      clientFactory() {
        return {
          async connectForUpdate() { return { machineId: "b-machine", rootPath: remoteRoot }; },
          async listDirectory() { throw new Error("Invalid package /home/hinoki/WorkWire/x/app.asar"); },
        };
      },
    });
    try {
      for (let cycle = 0; cycle < 4; cycle += 1) await mirror.syncNow();
      assert.equal(logs.filter((line) => /mirror linked/u.test(line)).length, 1);
      assert.equal(logs.filter((line) => /Invalid package/u.test(line)).length, 1);
    } finally {
      await mirror.stop();
    }
  });
});

test("snapshot and streamed digests are authenticated, complete and portal scoped", async () => {
  await withTempDir(async (rootPath) => {
    const service = createWwService({ host: "127.0.0.1", port: 0, rootPath, machineId: "b", token: "fixture" });
    const { port } = await service.start();
    const peer = { host: "127.0.0.1", port, token: "fixture", localMachineId: "a" };
    const client = createRemoteWwClient(peer);
    try {
      const denied = createRemoteWwClient({ ...peer, token: "bad" });
      await assert.rejects(denied.getMirrorSnapshot());
      await assert.rejects(denied.hashFiles(["abc"]));
      await fs.mkdir(path.join(rootPath, "nested"));
      const name = path.join(rootPath, "nested", "字.txt");
      await fs.writeFile(name, "abc");
      const paths = [name, path.join(rootPath, "missing")];
      assert.deepEqual(await client.hashFiles(paths), [
        { exists: true, sizeBytes: 3, sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" },
        { exists: false },
      ]);
      await assert.rejects(client.hashFiles([path.dirname(rootPath)]));
      await assert.rejects(client.hashFiles([path.join(rootPath, ".workwire", "secret")]));
      if (process.platform !== "win32") {
        const link = path.join(rootPath, "link-out");
        await fs.symlink(path.dirname(rootPath), link);
        await assert.rejects(client.hashFiles([path.join(link, "secret")]));
      }
      assert.deepEqual(await scanRemoteMirrorTree(client, rootPath, true), await scanLocalMirrorTree(rootPath));
      assert.deepEqual(await scanRemoteMirrorTree(client, rootPath, true), await scanRemoteMirrorTree(client, rootPath));
      // An unchanged tree revalidates as a bodiless 304; a change resends it.
      const url = `http://127.0.0.1:${port}/v1/mirror-snapshot`;
      const headers = { authorization: "Bearer fixture", "x-ww-machine-id": "a" };
      const full = await fetch(url, { headers });
      assert.equal(full.headers.get("content-encoding"), "gzip");
      const etag = full.headers.get("etag");
      const fullBody = await full.text();
      const unchanged = await fetch(url, { headers: { ...headers, "if-none-match": etag } });
      assert.equal(unchanged.status, 304);
      assert.equal(await unchanged.text(), "");
      assert.equal((await fetch(url, { headers: { ...headers, "if-none-match": "\"other\"" } })).status, 200);
      assert.equal((await fetch(url, { headers: { authorization: "Bearer bad", "if-none-match": etag } })).status, 401);
      const revalidated = await client.getMirrorSnapshot();
      revalidated.rows.pop();
      assert.deepEqual(await client.getMirrorSnapshot(), JSON.parse(fullBody));
      await fs.writeFile(path.join(rootPath, "nested", "new.txt"), "x");
      const changed = await fetch(url, { headers: { ...headers, "if-none-match": etag } });
      assert.equal(changed.status, 200);
      assert.notEqual(changed.headers.get("etag"), etag);
      assert.ok((await changed.json()).rows.some(([name]) => name === "nested/new.txt"));
      assert.ok((await client.getMirrorSnapshot()).rows.some(([name]) => name === "nested/new.txt"));
      const snapshot = await client.getMirrorSnapshot();
      snapshot.rows.pop();
      await assert.rejects(scanRemoteMirrorTree({ getMirrorSnapshot: () => snapshot }, rootPath, true), /Incomplete/);
      snapshot.rows.push(["../outside", "file", 1, 0]);
      await assert.rejects(scanRemoteMirrorTree({ getMirrorSnapshot: () => snapshot }, rootPath, true), /Invalid/);
    } finally { await service.stop(); }
  });
});

test("idle cycles do not rewrite state, including after an identical two-sided edit", async () => {
  await withTempDir(async (rootPath) => {
    const statePath = path.join(rootPath, ".workwire", "state.json");
    const mirror = createWwMirror({
      rootPath, statePath, machineId: "a", peer: { host: "peer", machineId: "b" },
      clientFactory: () => ({
        connectForUpdate: () => ({ rootPath, machineId: "b", capabilities: { mirrorSnapshot: 1 } }),
        async getMirrorSnapshot() {
          const rows = Array.from(await scanLocalMirrorTree(rootPath), ([n,r]) => [n,r.kind,r.size,r.mtimeMs]);
          return { rows, rootPath, count: rows.length };
        },
      }),
    });
    try {
      await fs.writeFile(path.join(rootPath, "shared"), "yes");
      await mirror.syncNow();
      assert.equal(JSON.parse(await fs.readFile(statePath)).local.shared.size, 3);
      await fs.utimes(statePath, 1000, 1000);
      await mirror.syncNow();
      assert.equal(mirror.getStatus().completedCycles, 2);
      assert.equal((await fs.stat(statePath)).mtimeMs, 1000000);
    } finally { await mirror.stop(); }
  });
});

test("names that differ only by case are held, never collapsed into one file or deleted", () => {
  const upper = record("file", 5, 1000);
  const lower = record("file", 5, 2000);
  const other = record("file", 1, 1000);
  // The real sequence: Case.txt was already shared when case.txt appeared.
  const local = new Map([["Case.txt", upper], ["case.txt", lower], ["other.txt", other]]);
  const remote = new Map([["Case.txt", upper]]);
  const planned = planWindowsPairActions({
    local, remote, previousLocal: new Map([["Case.txt", upper]]), previousRemote: new Map(remote), caseSensitiveTrees: [local],
  });
  assert.deepEqual(planned.held, ["Case.txt", "case.txt"]);
  assert.deepEqual(planned.actions.map(({ type, path: name }) => [type, name]), [["copy", "other.txt"]]);

  // State written by the old release already lists both spellings.
  const damaged = planWindowsPairActions({
    local, remote: new Map([["case.txt", lower], ["other.txt", other]]), previousLocal: new Map(local), previousRemote: new Map(local), caseSensitiveTrees: [local],
  });
  assert.deepEqual(damaged.actions, []);

  // Renaming one releases both.
  const renamed = new Map([["Case.txt", upper], ["case-2.txt", lower]]);
  const released = planWindowsPairActions({ local: renamed, remote, caseSensitiveTrees: [renamed] });
  assert.deepEqual(released.held, []);
  assert.deepEqual(released.actions.map(({ path: name }) => name), ["case-2.txt"]);
});

test("a name Windows refuses never blocks other paths or loses its directory", () => {
  const dir = record("directory");
  const file = record("file", 3, 1000);
  const local = new Map([["keep", dir], ["keep/a:b.txt", file], ["zz.txt", file]]);
  const first = planWindowsPairActions({ local, remote: new Map(), caseSensitiveTrees: [local] });
  assert.deepEqual(first.held, ["keep/a:b.txt"]);
  assert.deepEqual(first.actions.map(({ path: name }) => name).sort(), ["keep", "zz.txt"]);

  // Windows deletes the shared directory while Linux still holds the file.
  const shared = new Map([["keep", dir]]);
  const deleted = planWindowsPairActions({
    local, remote: new Map([["zz.txt", file]]), previousLocal: new Map([...shared, ["zz.txt", file]]),
    previousRemote: new Map([...shared, ["zz.txt", file]]), caseSensitiveTrees: [local],
  });
  assert.deepEqual(deleted.actions.map(({ type, from, path: name }) => [type, from, name]), [["copy", "local", "keep"]]);
});

test("a pair without a Windows machine keeps case-only siblings in sync", () => {
  const file = record("file", 3, 1000);
  const local = new Map([["Case.txt", file], ["case.txt", file]]);
  const planned = planWindowsPairActions({ local, remote: new Map(), caseSensitiveTrees: [] });
  assert.deepEqual(planned.held, []);
  assert.equal(planned.actions.length, 2);
});

test("a snapshot row Windows cannot name is reported instead of aborting the observation", async () => {
  const unrepresentable = new Set();
  const client = { getMirrorSnapshot: async () => ({
    version: 1, rootPath: "/srv/WorkWire", count: 3, rows: [["a\\b.txt", "file", 1, 1], ["c:d.txt", "file", 1, 1], ["ok.txt", "file", 1, 1]],
  }) };
  const records = await scanRemoteMirrorTree(client, "/srv/WorkWire", true, unrepresentable);
  assert.deepEqual([...records.keys()], ["ok.txt"]);
  assert.deepEqual([...unrepresentable].sort(), ["a\\b.txt", "c:d.txt"]);
});
