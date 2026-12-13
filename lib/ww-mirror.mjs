import crypto from "node:crypto";
import { rawFs as fs, rawFsp as fsp } from "./ww-raw-fs.mjs";
import path from "node:path";

import { createRemoteWwClient } from "./ww-client.mjs";
import {
  copyLocalPath,
  isWwTemporaryBasename,
  pathExists,
  writeReadableToFile,
  WW_INTERNAL_PORTAL_BASENAMES,
} from "./ww-fs.mjs";

export const WW_MIRROR_VERSION = 2;
export const WW_MIRROR_INTERVAL_MS = 1_500;
export const WW_MIRROR_IDLE_INTERVAL_MS = 5_000;
export const WW_MIRROR_MUTATION_IDLE_MS = 3_000;
export const WW_MIRROR_SCAN_CONCURRENCY = 12;
export const WW_MIRROR_INTERNAL_NAMES = WW_INTERNAL_PORTAL_BASENAMES;
export const WW_MIRROR_TRANSIENT_ROOT_PREFIXES = Object.freeze([
  ".ww-headroom-",
]);

function normalizePath(value = "") {
  return path.resolve(String(value || ""));
}

function normalizeRelative(value = "") {
  const raw = String(value || "").replaceAll(path.sep, "/");
  if (!raw || raw.startsWith("/") || raw.includes("\0")) {
    return "";
  }
  const segments = raw.split("/").filter((segment) => segment && segment !== ".");
  if (segments.some((segment) => segment === "..")) {
    return "";
  }
  return segments.join("/");
}

function pathFor(rootPath, relativePath) {
  const normalizedRoot = normalizePath(rootPath);
  const normalizedRelative = normalizeRelative(relativePath);
  if (!normalizedRelative) {
    const error = new Error("WorkWire mirror refused an empty or unsafe relative path.");
    error.code = "ERR_WW_MIRROR_PATH";
    throw error;
  }
  return path.join(normalizedRoot, ...normalizedRelative.split("/"));
}

// The paired PC may run a different OS than this one, so its root path must be
// normalized and joined with the peer's path flavor, never the local one.
function remotePathApiFor(rootPath = "") {
  return /^(?:[A-Za-z]:[\\/]|\\\\)/u.test(String(rootPath || "").trim()) ? path.win32 : path.posix;
}

function normalizeRemoteRootPath(value = "") {
  const trimmed = String(value || "").trim();
  if (!trimmed) {
    return "";
  }
  const api = remotePathApiFor(trimmed);
  const normalized = api.normalize(trimmed);
  return normalized !== api.parse(normalized).root && normalized.endsWith(api.sep)
    ? normalized.slice(0, -1)
    : normalized;
}

function remoteRootPathsEqual(leftRootPath, rightRootPath) {
  const left = normalizeRemoteRootPath(leftRootPath);
  const right = normalizeRemoteRootPath(rightRootPath);
  return remotePathApiFor(left || right) === path.win32
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function remotePathFor(remoteRootPath, relativePath) {
  const api = remotePathApiFor(remoteRootPath);
  const normalizedRelative = normalizeRelative(relativePath);
  if (!normalizedRelative) {
    const error = new Error("WorkWire mirror refused an empty or unsafe relative path.");
    error.code = "ERR_WW_MIRROR_PATH";
    throw error;
  }
  return api.join(normalizeRemoteRootPath(remoteRootPath), ...normalizedRelative.split("/"));
}

function recordSignature(record) {
  if (!record) return "missing";
  if (record.kind === "directory") return "directory";
  return [record.kind, Number(record.size) || 0, Math.round(Number(record.mtimeMs) || 0)].join(":");
}

function recordsEqual(left, right) {
  return recordSignature(left) === recordSignature(right);
}

function sameObservation(previous, next) {
  if (previous.size !== next.size) return false;
  for (const [name, record] of next) {
    if (!recordsEqual(record, previous.get(name))) return false;
  }
  return true;
}

function serializeRecords(records) {
  return Object.fromEntries([...records.entries()].map(([relativePath, record]) => [
    relativePath,
    {
      kind: record.kind,
      size: Number(record.size) || 0,
      mtimeMs: Math.round(Number(record.mtimeMs) || 0),
    },
  ]));
}

function deserializeRecords(records = {}) {
  const result = new Map();
  for (const [relativePath, record] of Object.entries(records || {})) {
    const normalizedRelative = normalizeRelative(relativePath);
    const kind = String(record?.kind || "");
    if (!normalizedRelative || (kind !== "file" && kind !== "directory")) {
      continue;
    }
    result.set(normalizedRelative, {
      kind,
      size: Number(record?.size) || 0,
      mtimeMs: Math.round(Number(record?.mtimeMs) || 0),
    });
  }
  return result;
}

function makeRecord(kind, stats) {
  return {
    kind,
    size: kind === "file" ? Number(stats.size) || 0 : 0,
    mtimeMs: Math.round(Number(stats.mtimeMs) || 0),
  };
}

function shouldSkipRootName(name) {
  const normalizedName = String(name || "");
  return WW_MIRROR_INTERNAL_NAMES.includes(normalizedName)
    || WW_MIRROR_TRANSIENT_ROOT_PREFIXES.some((prefix) => normalizedName.startsWith(prefix));
}

function shouldSkipEntry(name, relativeDirectory = "") {
  return isWwTemporaryBasename(name)
    || (!relativeDirectory && shouldSkipRootName(name));
}

export async function scanLocalMirrorTree(rootPath) {
  const normalizedRoot = normalizePath(rootPath);
  const records = new Map();
  const canonicalRoot = await fsp.realpath(normalizedRoot);
  const queue = [{ directoryPath: normalizedRoot, relativeDirectory: "" }];
  let cursor = 0;
  while (cursor < queue.length) {
    const batch = queue.slice(cursor, cursor + WW_MIRROR_SCAN_CONCURRENCY);
    cursor += batch.length;
    const scanned = await Promise.all(batch.map(async (current) => {
      // Reject directories replaced by symlinks after their parent's lstat.
      const actual = await fsp.realpath(current.directoryPath);
      if (path.relative(path.join(canonicalRoot, current.relativeDirectory), actual)) {
        throw new Error("Mirror directory changed during scan.");
      }
      const entries = await fsp.readdir(current.directoryPath, { withFileTypes: true });
      entries.sort((left, right) => left.name.localeCompare(right.name));
      const inspected = await Promise.all(entries.map(async (entry) => {
        if (shouldSkipEntry(entry.name, current.relativeDirectory)) return null;
        const relativePath = normalizeRelative(
          current.relativeDirectory ? `${current.relativeDirectory}/${entry.name}` : entry.name,
        );
        const absolutePath = path.join(current.directoryPath, entry.name);
        const stats = await fsp.lstat(absolutePath);
        if (stats.isSymbolicLink()) return null;
        if (stats.isDirectory()) {
          return { relativePath, absolutePath, record: makeRecord("directory", stats), directory: true };
        }
        return stats.isFile()
          ? { relativePath, absolutePath, record: makeRecord("file", stats), directory: false }
          : null;
      }));
      return inspected.filter(Boolean);
    }));
    for (const inspected of scanned) {
      for (const entry of inspected) {
        records.set(entry.relativePath, entry.record);
        if (entry.directory) {
          queue.push({ directoryPath: entry.absolutePath, relativeDirectory: entry.relativePath });
        }
      }
    }
  }
  return records;
}

// One authenticated response replaces one round trip per directory. Incomplete
// or malformed observations must abort the cycle, never imply mass deletion.
function decodeSnapshot(snapshot, rootPath, unrepresentable) {
  if (!remoteRootPathsEqual(snapshot?.rootPath, rootPath)
    || !Array.isArray(snapshot?.rows) || snapshot.count !== snapshot.rows.length) {
    throw new Error("Incomplete mirror snapshot.");
  }
  const records = new Map();
  for (const [name, kind, size, mtimeMs] of snapshot.rows) {
    // Legal on a Linux peer but ambiguous as a relative path here. Never use
    // it as one, and do not let it abort the observation of every other file.
    if (typeof name === "string" && (name.includes("\\") || /^[a-z]:/iu.test(name))) {
      unrepresentable?.add(name);
      continue;
    }
    if (!name || typeof name !== "string" || normalizeRelative(name) !== name
      || records.has(name)
      || shouldSkipRootName(name.split("/")[0]) || name.split("/").some(isWwTemporaryBasename)
      || !["directory", "file"].includes(kind) || !Number.isSafeInteger(size)
      || size < 0 || !Number.isSafeInteger(mtimeMs)) throw new Error("Invalid mirror record.");
    records.set(name, { kind, size, mtimeMs });
  }
  for (const name of records.keys()) {
    const parent = path.posix.dirname(name);
    if (parent !== "." && records.get(parent)?.kind !== "directory") throw new Error("Missing mirror parent.");
  }
  return records;
}

export async function scanRemoteMirrorTree(client, rootPath, snapshotSupported = false, unrepresentable = null) {
  if (snapshotSupported) return decodeSnapshot(await client.getMirrorSnapshot(), rootPath, unrepresentable);
  const remoteApi = remotePathApiFor(rootPath);
  const normalizedRoot = normalizeRemoteRootPath(rootPath);
  const records = new Map();
  const queue = [normalizedRoot];
  let cursor = 0;
  while (cursor < queue.length) {
    const batch = queue.slice(cursor, cursor + WW_MIRROR_SCAN_CONCURRENCY);
    cursor += batch.length;
    const listings = await Promise.all(batch.map(async (directoryPath) => ({
      directoryPath,
      listing: await client.listDirectory({ path: directoryPath, includeHidden: true }),
    })));
    for (const { listing } of listings) {
      const items = [...(listing.items || [])].sort((left, right) => left.name.localeCompare(right.name));
      for (const item of items) {
        const relativePath = normalizeRelative(
          remoteApi.relative(normalizedRoot, item.path).split(remoteApi.sep).join("/"),
        );
        if (
          !relativePath
          || isWwTemporaryBasename(item.name)
          || (!relativePath.includes("/") && shouldSkipRootName(item.name))
        ) {
          continue;
        }
        if (item.kind !== "file" && item.kind !== "directory") continue;
        records.set(relativePath, {
          kind: item.kind,
          size: Number(item.size) || 0,
          mtimeMs: Math.round(Number(item.mtimeMs) || 0),
        });
        if (item.kind === "directory") queue.push(item.path);
      }
    }
  }
  return records;
}

function isDescendant(relativePath, parentPath) {
  return relativePath !== parentPath && relativePath.startsWith(`${parentPath}/`);
}

function addUniqueDelete(actions, relativePath) {
  if (!relativePath) return;
  if (actions.some((action) => action.type === "delete" && (
    action.path === relativePath || isDescendant(relativePath, action.path)
  ))) {
    return;
  }
  for (let index = actions.length - 1; index >= 0; index -= 1) {
    const action = actions[index];
    if (action.type === "delete" && isDescendant(action.path, relativePath)) {
      actions.splice(index, 1);
    }
  }
  actions.push({ type: "delete", path: relativePath });
}

function chooseWinner(localRecord, remoteRecord, machineId, peerMachineId = "") {
  if ((localRecord?.mtimeMs || 0) !== (remoteRecord?.mtimeMs || 0)) {
    return (localRecord?.mtimeMs || 0) > (remoteRecord?.mtimeMs || 0) ? "local" : "remote";
  }
  return String(machineId || "") <= String(peerMachineId || "") ? "local" : "remote";
}

export function isWwMirrorVanishedError(error) {
  const code = String(error?.code || "");
  return code === "ENOENT" || code === "ERR_NOT_FOUND" || Number(error?.status) === 404;
}

export function isMirrorLeader(machineId = "", peerMachineId = "") {
  const localId = String(machineId || "");
  const remoteId = String(peerMachineId || "");
  return !localId || !remoteId || localId <= remoteId;
}

export function buildMirrorConflictPath(relativePath, losingMachineId = "", record = {}) {
  const normalizedRelative = normalizeRelative(relativePath);
  if (!normalizedRelative) {
    throw new Error("A valid relative path is required for a WorkWire conflict copy.");
  }
  const parsed = path.posix.parse(normalizedRelative);
  const machineTag = crypto.createHash("sha256")
    .update(String(losingMachineId || "unknown"))
    .digest("hex")
    .slice(0, 8);
  const timestamp = Math.max(0, Math.round(Number(record?.mtimeMs) || 0));
  const extension = record?.kind === "file" ? parsed.ext : "";
  const stem = extension ? parsed.base.slice(0, -extension.length) : parsed.base;
  const suffix = ` (WW conflict ${machineTag}-${timestamp})`;
  let conflictName = `${stem}${suffix}${extension}`;
  if (Buffer.byteLength(conflictName) > 240) {
    const pathTag = crypto.createHash("sha256").update(normalizedRelative).digest("hex").slice(0, 12);
    conflictName = `WW conflict ${pathTag}-${machineTag}-${timestamp}${extension}`;
  }
  return parsed.dir ? `${parsed.dir}/${conflictName}` : conflictName;
}

export function planMirrorActions({
  local,
  remote,
  previousLocal = new Map(),
  previousRemote = new Map(),
  machineId = "",
  peerMachineId = "",
} = {}) {
  const paths = new Set([
    ...local.keys(),
    ...remote.keys(),
    ...previousLocal.keys(),
    ...previousRemote.keys(),
  ]);
  const actions = [];

  for (const relativePath of [...paths].sort()) {
    const localRecord = local.get(relativePath) || null;
    const remoteRecord = remote.get(relativePath) || null;
    const previousLocalRecord = previousLocal.get(relativePath) || null;
    const previousRemoteRecord = previousRemote.get(relativePath) || null;
    const localChanged = !recordsEqual(localRecord, previousLocalRecord);
    const remoteChanged = !recordsEqual(remoteRecord, previousRemoteRecord);

    if (localRecord && remoteRecord && recordsEqual(localRecord, remoteRecord)) {
      continue;
    }

    if (!localRecord && !remoteRecord) {
      continue;
    }

    if (localRecord && !remoteRecord) {
      if (previousRemoteRecord && remoteChanged && !localChanged) {
        addUniqueDelete(actions, relativePath);
      } else {
        actions.push({ type: "copy", from: "local", path: relativePath, record: localRecord });
      }
      continue;
    }

    if (!localRecord && remoteRecord) {
      if (previousLocalRecord && localChanged && !remoteChanged) {
        addUniqueDelete(actions, relativePath);
      } else {
        actions.push({ type: "copy", from: "remote", path: relativePath, record: remoteRecord });
      }
      continue;
    }

    if (localChanged && !remoteChanged) {
      actions.push({ type: "copy", from: "local", path: relativePath, record: localRecord });
    } else if (remoteChanged && !localChanged) {
      actions.push({ type: "copy", from: "remote", path: relativePath, record: remoteRecord });
    } else {
      const winner = chooseWinner(localRecord, remoteRecord, machineId, peerMachineId);
      actions.push({
        type: "copy",
        from: winner,
        path: relativePath,
        record: winner === "local" ? localRecord : remoteRecord,
        conflict: true,
      });
    }
  }

  const fileReplacements = actions.filter((action) => {
    if (action.type !== "copy" || action.record?.kind !== "file") return false;
    const losingRecord = action.from === "local"
      ? remote.get(action.path)
      : local.get(action.path);
    return losingRecord?.kind === "directory";
  });
  return actions.filter((action) => !fileReplacements.some((replacement) => (
    action !== replacement && isDescendant(action.path, replacement.path)
  ))).sort((left, right) => {
    if (left.type !== right.type) return left.type === "delete" ? 1 : -1;
    const leftDepth = left.path.split("/").length;
    const rightDepth = right.path.split("/").length;
    return left.type === "delete" ? rightDepth - leftDepth : leftDepth - rightDepth;
  });
}

const WINDOWS_INVALID_NAME = /[<>:"|?*\\\u0000-\u001f]/u;

// Windows folds case and refuses some characters, so a Linux tree can hold
// names the pair cannot both store. Mirroring `Case` and `case` writes one
// Windows file and then reads the other as deleted, which destroyed it on
// Linux; a name like `a:b` failed every cycle and blocked all later paths.
// Hold those names, in every tree and state: never copy or delete them, nor a
// directory containing them, until they are renamed. Everything else syncs.
export function planWindowsPairActions({
  local, remote, previousLocal = new Map(), previousRemote = new Map(), caseSensitiveTrees = [],
  unrepresentable = new Set(), ...identity
} = {}) {
  const heldKeys = new Set();
  const held = new Set(unrepresentable);
  for (const tree of caseSensitiveTrees) {
    const spellings = new Map();
    for (const name of tree.keys()) {
      const key = name.toLowerCase();
      const twin = spellings.get(key);
      if (twin === undefined) spellings.set(key, name);
      else { held.add(twin); held.add(name); }
      if (WINDOWS_INVALID_NAME.test(name)) held.add(name);
    }
  }
  if (held.size === 0) {
    return { local, remote, held: [], actions: planMirrorActions({ local, remote, previousLocal, previousRemote, ...identity }) };
  }
  const heldParents = new Set();
  for (const name of held) {
    const key = name.toLowerCase();
    heldKeys.add(key);
    for (let end = key.lastIndexOf("/"); end > 0; end = key.lastIndexOf("/", end - 1)) heldParents.add(key.slice(0, end));
  }
  const isHeld = (name) => {
    const key = name.toLowerCase();
    if (heldKeys.has(key)) return true;
    for (let end = key.lastIndexOf("/"); end > 0; end = key.lastIndexOf("/", end - 1)) {
      if (heldKeys.has(key.slice(0, end))) return true;
    }
    return false;
  };
  const without = (tree, skip) => new Map([...tree].filter(([name]) => !skip(name)));
  const trees = { local: without(local, isHeld), remote: without(remote, isHeld) };
  const containsHeld = (action) => heldParents.has(action.path.toLowerCase());
  let state = { previousLocal: without(previousLocal, isHeld), previousRemote: without(previousRemote, isHeld) };
  let actions = planMirrorActions({ ...trees, ...state, ...identity });
  if (actions.some((action) => action.type === "delete" && containsHeld(action))) {
    // The other side removed a directory that still holds such a name: forget
    // that directory was shared, so it is restored instead of deleted.
    const isParent = (name) => heldParents.has(name.toLowerCase());
    state = { previousLocal: without(state.previousLocal, isParent), previousRemote: without(state.previousRemote, isParent) };
    actions = planMirrorActions({ ...trees, ...state, ...identity });
  }
  actions = actions.filter((action) => !containsHeld(action) || (action.type === "copy" && action.record?.kind === "directory"));
  return { ...trees, held: [...held].sort(), actions };
}

async function removeLocalPath(rootPath, relativePath) {
  await fsp.rm(pathFor(rootPath, relativePath), { recursive: true, force: true });
}

async function ensureLocalDirectory(rootPath, relativePath) {
  await fsp.mkdir(pathFor(rootPath, relativePath), { recursive: true });
}

async function deleteRemotePath(remote, remotePath) {
  const results = await remote.deletePaths({ paths: [remotePath] });
  const failure = results.find((result) => !result?.ok);
  if (failure) {
    const error = new Error(failure?.error?.message || `WorkWire could not delete ${remotePath}.`);
    error.code = failure?.error?.code || "ERR_WW_REMOTE_DELETE";
    throw error;
  }
}

async function preserveConflictCopy({
  action,
  rootPath,
  remote,
  remoteRootPath,
  localRecords,
  remoteRecords,
  machineId,
  peerMachineId,
}) {
  const losingSide = action.from === "local" ? "remote" : "local";
  const losingRecord = losingSide === "local"
    ? localRecords.get(action.path)
    : remoteRecords.get(action.path);
  if (!losingRecord) {
    return "";
  }

  const conflictPath = buildMirrorConflictPath(
    action.path,
    losingSide === "local" ? machineId : peerMachineId,
    losingRecord,
  );
  if (losingSide === "local") {
    const destinationPath = pathFor(rootPath, conflictPath);
    if (!await pathExists(destinationPath)) {
      await copyLocalPath(
        pathFor(rootPath, action.path),
        destinationPath,
        { overwrite: false },
      );
    }
  } else {
    const destinationPath = remotePathFor(remoteRootPath, conflictPath);
    const existing = await remote.stat({ path: destinationPath, allowMissing: true });
    if (!existing) {
      await remote.copyPath({
        sourcePath: remotePathFor(remoteRootPath, action.path),
        destinationPath,
        overwrite: false,
      });
    }
  }
  return conflictPath;
}

async function copyLocalToRemote({ rootPath, remote, remoteRootPath, relativePath, record }) {
  const remotePath = remotePathFor(remoteRootPath, relativePath);
  const localPath = pathFor(rootPath, relativePath);
  const existing = await remote.stat({ path: remotePath, allowMissing: true });
  if (record.kind === "directory") {
    if (existing && existing.kind !== "directory") {
      await deleteRemotePath(remote, remotePath);
    }
    await remote.createDirectory({ path: remotePath });
    return;
  }
  await remote.uploadFileStream(remotePath, fs.createReadStream(localPath), {
    overwrite: true,
    mtimeMs: record.mtimeMs,
  });
}

async function copyRemoteToLocal({ rootPath, remote, remoteRootPath, relativePath, record }) {
  const remotePath = remotePathFor(remoteRootPath, relativePath);
  const localPath = pathFor(rootPath, relativePath);
  const localStats = await fsp.lstat(localPath).catch(() => null);
  if (record.kind === "directory") {
    if (localStats && !localStats.isDirectory()) {
      await fsp.rm(localPath, { recursive: true, force: true });
    }
    await ensureLocalDirectory(rootPath, relativePath);
    return;
  }
  const download = await remote.createDownloadStream(remotePath);
  await writeReadableToFile(localPath, download.stream, {
    overwrite: true,
    mtimeMs: record.mtimeMs,
  });
}

async function readState(statePath) {
  try {
    const raw = JSON.parse(await fsp.readFile(statePath, "utf8"));
    if (raw?.version !== WW_MIRROR_VERSION) {
      throw new Error("WorkWire mirror state version is not current.");
    }
    return {
      version: WW_MIRROR_VERSION,
      local: deserializeRecords(raw.local),
      remote: deserializeRecords(raw.remote),
    };
  } catch {
    return {
      version: WW_MIRROR_VERSION,
      local: new Map(),
      remote: new Map(),
    };
  }
}

async function writeState(statePath, state) {
  const stateDirectory = path.dirname(statePath);
  await fsp.mkdir(stateDirectory, { recursive: true, mode: 0o700 });
  await fsp.chmod(stateDirectory, 0o700);
  const temporaryPath = `${statePath}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`;
  try {
    await fsp.writeFile(temporaryPath, JSON.stringify({
      version: WW_MIRROR_VERSION,
      local: serializeRecords(state.local),
      remote: serializeRecords(state.remote),
      updatedAt: new Date().toISOString(),
    }, null, 2), {
      mode: 0o600,
      flag: "wx",
    });
    await fsp.rename(temporaryPath, statePath);
    await fsp.chmod(statePath, 0o600);
  } finally {
    await fsp.rm(temporaryPath, { force: true }).catch(() => {});
  }
}

export function createWwMirror({
  rootPath,
  statePath,
  peer = {},
  getPeer = () => peer,
  machineId = "",
  intervalMs = WW_MIRROR_INTERVAL_MS,
  idleIntervalMs = WW_MIRROR_IDLE_INTERVAL_MS,
  log = () => {},
  clientFactory = createRemoteWwClient,
  peerMachineId = String(peer?.machineId || "").trim(),
  expectedRemoteRootPath = rootPath,
  isReadyToSync = () => true,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
} = {}) {
  const normalizedRootPath = normalizePath(rootPath);
  const normalizedExpectedRemoteRootPath = normalizeRemoteRootPath(expectedRemoteRootPath);
  const normalizedStatePath = normalizePath(statePath || path.join(normalizedRootPath, ".workwire", "config", "ww-mirror-state.json"));
  const normalizedIntervalMs = Math.max(500, Number(intervalMs) || WW_MIRROR_INTERVAL_MS);
  const normalizedIdleIntervalMs = Math.max(
    normalizedIntervalMs,
    Number(idleIntervalMs) || WW_MIRROR_IDLE_INTERVAL_MS,
  );
  let timer = null;
  let started = false;
  let running = false;
  let stopped = false;
  let statePromise = readState(normalizedStatePath);
  let client = null;
  let clientPeerKey = "";
  let connectedPeerMachineId = "";
  let snapshotSupported = false;
  let heldPaths = [];
  let stateDirty = false;
  let remoteRootPath = "";
  let lastError = "";
  let lastLinkLine = "";
  let role = "waiting";
  const instanceId = crypto.randomBytes(8).toString("hex");
  let completedCycles = 0;
  let lastStartedAt = "";
  let lastCompletedAt = "";

  function scheduleNext(delayMs) {
    if (!started || stopped || timer) return;
    timer = setTimeoutImpl(() => {
      timer = null;
      void syncOnce();
    }, Math.max(500, Number(delayMs) || normalizedIntervalMs));
    timer?.unref?.();
  }

  function resetConnection() {
    client = null;
    remoteRootPath = "";
    connectedPeerMachineId = "";
  }

  function buildPeerKey(activePeer = {}) {
    return JSON.stringify([
      String(activePeer.host || "").trim(),
      Number(activePeer.port) || 0,
      String(activePeer.machineId || "").trim(),
      String(activePeer.token || ""),
    ]);
  }

  async function syncOnce() {
    if (stopped || running) return;
    running = true;
    let nextDelayMs = normalizedIntervalMs;
    try {
      if (!await Promise.resolve(isReadyToSync())) {
        role = "paused";
        nextDelayMs = normalizedIdleIntervalMs;
        return;
      }
      const activePeer = await Promise.resolve(getPeer());
      if (!activePeer?.host) {
        role = "waiting";
        clientPeerKey = "";
        resetConnection();
        lastError = "";
        nextDelayMs = normalizedIdleIntervalMs;
        return;
      }

      const nextPeerKey = buildPeerKey(activePeer);
      if (clientPeerKey !== nextPeerKey) {
        resetConnection();
        clientPeerKey = nextPeerKey;
      }
      const configuredPeerMachineId = String(
        activePeer.machineId || peerMachineId || connectedPeerMachineId || "",
      ).trim();
      if (!isMirrorLeader(machineId, configuredPeerMachineId)) {
        role = "follower";
        lastError = "";
        nextDelayMs = normalizedIdleIntervalMs;
        return;
      }
      role = "leader";

      if (!client) {
        client = clientFactory({
          ...activePeer,
          localMachineId: machineId,
        });
        // The mirror is WorkWire's permanent update channel. It keeps the
        // paired source trees converged while desktop app versions differ,
        // but still requires the authenticated, pinned update protocol.
        const info = await client.connectForUpdate();
        snapshotSupported = info?.capabilities?.mirrorSnapshot === 1 && typeof client.getMirrorSnapshot === "function";
        connectedPeerMachineId = String(info?.machineId || configuredPeerMachineId || "").trim();
        if (
          configuredPeerMachineId
          && connectedPeerMachineId
          && configuredPeerMachineId !== connectedPeerMachineId
        ) {
          const error = new Error("WorkWire mirror paused because the responding machine does not match the paired peer.");
          error.code = "ERR_WW_MIRROR_PEER_MISMATCH";
          throw error;
        }
        if (!isMirrorLeader(machineId, connectedPeerMachineId)) {
          role = "follower";
          lastError = "";
          nextDelayMs = normalizedIdleIntervalMs;
          return;
        }
        if (!String(info?.rootPath || "").trim()) {
          const error = new Error("WorkWire mirror paused because the peer did not advertise its root path.");
          error.code = "ERR_WW_MIRROR_ROOT_MISSING";
          throw error;
        }
        remoteRootPath = normalizeRemoteRootPath(info.rootPath);
        if (!remoteRootPathsEqual(remoteRootPath, normalizedExpectedRemoteRootPath)) {
          const error = new Error(`WorkWire mirror paused: peer root is ${remoteRootPath}, expected ${normalizedExpectedRemoteRootPath}.`);
          error.code = "ERR_WW_MIRROR_ROOT_MISMATCH";
          throw error;
        }
        // A cycle that keeps failing reconnects every few seconds; announce
        // the link once per healthy stretch instead of on every retry.
        const linkLine = `WorkWire mirror linked with ${activePeer.host}:${activePeer.port} at ${remoteRootPath}`;
        if (linkLine !== lastLinkLine) log(linkLine);
        lastLinkLine = linkLine;
      }

      lastStartedAt = new Date().toISOString();
      const unrepresentable = new Set();
      const [scannedLocal, scannedRemote, previous] = await Promise.all([
        scanLocalMirrorTree(normalizedRootPath),
        scanRemoteMirrorTree(client, remoteRootPath, snapshotSupported, unrepresentable),
        statePromise,
      ]);
      const localIsWindows = remotePathApiFor(normalizedRootPath) === path.win32;
      const remoteIsWindows = remotePathApiFor(remoteRootPath) === path.win32;
      const windowsPair = localIsWindows || remoteIsWindows;
      const { local, remote, actions, held } = planWindowsPairActions({
        local: scannedLocal,
        remote: scannedRemote,
        previousLocal: previous.local,
        previousRemote: previous.remote,
        caseSensitiveTrees: windowsPair
          ? [...(localIsWindows ? [] : [scannedLocal]), ...(remoteIsWindows ? [] : [scannedRemote])]
          : [],
        unrepresentable,
        machineId,
        peerMachineId: connectedPeerMachineId || configuredPeerMachineId,
      });
      if (held.join("\0") !== heldPaths.join("\0")) {
        log(held.length === 0
          ? "WorkWire mirror holds no unrepresentable names any more"
          : `WorkWire mirror holds ${held.length} ${held.length === 1 ? "name" : "names"} Windows cannot store beside the others; rename to sync: ${held.slice(0, 5).join(", ")}`);
      }
      heldPaths = held;

      let vanished = 0;
      const applyAction = async (action) => {
        if (action.type === "delete") {
          if (local.has(action.path)) {
            await removeLocalPath(normalizedRootPath, action.path);
          }
          if (remote.has(action.path)) {
            await deleteRemotePath(client, remotePathFor(remoteRootPath, action.path));
          }
          log(`WorkWire mirror deleted ${action.path}`);
          return;
        }

        if (action.conflict) {
          const conflictPath = await preserveConflictCopy({
            action,
            rootPath: normalizedRootPath,
            remote: client,
            remoteRootPath,
            localRecords: local,
            remoteRecords: remote,
            machineId,
            peerMachineId: connectedPeerMachineId || configuredPeerMachineId,
          });
          if (conflictPath) {
            log(`WorkWire mirror preserved the losing version as ${conflictPath}`);
          }
        }

        if (action.from === "local") {
          await copyLocalToRemote({
            rootPath: normalizedRootPath,
            remote: client,
            remoteRootPath,
            relativePath: action.path,
            record: action.record,
          });
        } else {
          await copyRemoteToLocal({
            rootPath: normalizedRootPath,
            remote: client,
            remoteRootPath,
            relativePath: action.path,
            record: action.record,
          });
        }
        log(`WorkWire mirror ${action.conflict ? "resolved conflict and " : ""}copied ${action.path} ${action.from} -> ${action.from === "local" ? "remote" : "local"}`);
      };
      for (const action of actions) {
        try {
          await applyAction(action);
        } catch (error) {
          // Apps drop short-lived request and lock files into the Portal and
          // delete them a moment later. One file vanishing between the scan
          // and its copy is not a failed cycle: skip it, keep going, and let
          // the verification scan below record what is really there.
          if (!isWwMirrorVanishedError(error)) throw error;
          vanished += 1;
        }
      }
      if (vanished > 0) {
        log(`WorkWire mirror skipped ${vanished} ${vanished === 1 ? "path that" : "paths that"} vanished mid-copy`);
      }

      // The initial local/remote pair is already authoritative for a clean
      // cycle.  Repeating both full-tree scans here made the permanent mirror
      // spend most of its time rescanning a large portal every 1.5 seconds.
      // A mutation can change metadata or create a conflict copy, so retain
      // the post-write verification scan for those cycles only.
      let nextState = { local, remote };
      if (actions.length > 0) {
        const [observedLocal, observedRemote] = await Promise.all([
          scanLocalMirrorTree(normalizedRootPath),
          scanRemoteMirrorTree(client, remoteRootPath, snapshotSupported),
        ]);
        // Only advance paths this cycle acted upon. Other changes made while
        // copying must remain visible as changes in the following cycle.
        const mergeActed = (before, after) => {
          const result = new Map(before);
          for (const name of new Set([...before.keys(), ...after.keys()])) {
            if (!actions.some((action) => name === action.path || isDescendant(name, action.path))) continue;
            if (after.has(name)) result.set(name, after.get(name));
            else result.delete(name);
          }
          return result;
        };
        nextState = { local: mergeActed(local, observedLocal), remote: mergeActed(remote, observedRemote) };
      }
      // Changes on both sides can converge without actions. Compare both
      // observations, and retry failed persistence even on the next idle pass.
      stateDirty ||= actions.length > 0 || !sameObservation(previous.local, nextState.local)
        || !sameObservation(previous.remote, nextState.remote);
      statePromise = Promise.resolve(nextState);
      if (stateDirty) {
        await writeState(normalizedStatePath, nextState);
        stateDirty = false;
      }
      completedCycles += 1;
      lastCompletedAt = new Date().toISOString();
      lastError = "";
      lastLinkLine = "";
      nextDelayMs = actions.length > 0 ? normalizedIntervalMs : normalizedIdleIntervalMs;
    } catch (error) {
      const nextError = String(error?.message || "WorkWire mirror failed.");
      if (nextError !== lastError) {
        log(nextError);
      }
      lastError = nextError;
      resetConnection();
    } finally {
      running = false;
      scheduleNext(nextDelayMs);
    }
  }

  return {
    start() {
      stopped = false;
      started = true;
      if (!timer && !running) {
        void syncOnce();
      }
    },
    async stop() {
      started = false;
      stopped = true;
      if (timer) {
        clearTimeoutImpl(timer);
        timer = null;
      }
      while (running) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    },
    getStatus() {
      return {
        connected: Boolean(client && remoteRootPath),
        role,
        rootPath: normalizedRootPath,
        remoteRootPath,
        peerMachineId: connectedPeerMachineId || String(peerMachineId || "").trim(),
        error: lastError,
        instanceId,
        running,
        completedCycles,
        snapshotSupported,
        heldCount: heldPaths.length,
        heldPaths: heldPaths.slice(0, 20),
        lastStartedAt,
        lastCompletedAt,
      };
    },
    syncNow: syncOnce,
  };
}

export function buildMirrorStateHash(state = {}) {
  return crypto.createHash("sha256").update(JSON.stringify(state)).digest("hex");
}
