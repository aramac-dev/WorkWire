#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_BYTES = 2 * 1024 * 1024 * 1024;
const DEFAULT_DOWNLOAD_URL = "https://speed.cloudflare.com/__down?bytes=10485760";

function parseArgs(argv = process.argv.slice(2)) {
  const flags = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = String(argv[index] || "");
    if (!token.startsWith("--")) throw new TypeError(`Unexpected argument: ${token}`);
    const key = token.slice(2);
    if (["managed", "json", "allow-source-drift"].includes(key)) {
      flags[key] = true;
      continue;
    }
    if (argv[index + 1] === undefined) throw new TypeError(`--${key} requires a value.`);
    flags[key] = String(argv[index + 1]);
    index += 1;
  }
  return flags;
}

function assert(condition, message, code = "ERR_WW_INTERNET_HEADROOM_ASSERTION") {
  if (condition) return;
  const error = new Error(message);
  error.code = code;
  throw error;
}

function secondsSince(started) {
  return Number(process.hrtime.bigint() - started) / 1e9;
}

function mibPerSecond(bytes, seconds) {
  return seconds > 0 ? Number((bytes / 1024 / 1024 / seconds).toFixed(2)) : 0;
}

async function hashZeroBytes(bytes) {
  const hash = crypto.createHash("sha256");
  const chunk = Buffer.alloc(4 * 1024 * 1024);
  let remaining = bytes;
  while (remaining > 0) {
    const size = Math.min(chunk.length, remaining);
    hash.update(size === chunk.length ? chunk : chunk.subarray(0, size));
    remaining -= size;
    if (remaining % (32 * 1024 * 1024) === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
  return hash.digest("hex");
}

async function hashDownload(endpoint, targetPath) {
  const download = await endpoint.createDownloadStream(targetPath, { timeoutMs: 0 });
  const hash = crypto.createHash("sha256");
  let bytes = 0;
  for await (const chunk of download.stream) {
    bytes += chunk.length;
    hash.update(chunk);
  }
  return { bytes, hash: hash.digest("hex") };
}

async function measureInternetDownload(url, redirectCount = 0) {
  assert(redirectCount <= 5, "Internet control exceeded five redirects.", "ERR_WW_INTERNET_REDIRECT");
  const startedAt = Date.now();
  const started = process.hrtime.bigint();
  const target = new URL(url);
  const transport = target.protocol === "https:" ? https : http;
  const response = await new Promise((resolve, reject) => {
    const request = transport.get(target, {
      family: 4,
      headers: { "cache-control": "no-cache", "user-agent": "WorkWire-headroom-proof/1" },
    }, resolve);
    request.setTimeout(120_000, () => {
      const error = new Error("Internet control timed out after 120 seconds.");
      error.code = "ERR_WW_INTERNET_TIMEOUT";
      request.destroy(error);
    });
    request.on("error", reject);
  });
  if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
    response.resume();
    return measureInternetDownload(new URL(response.headers.location, target).href, redirectCount + 1);
  }
  assert(
    response.statusCode >= 200 && response.statusCode < 300,
    `Internet control returned HTTP ${response.statusCode}.`,
    "ERR_WW_INTERNET_HTTP",
  );
  let bytes = 0;
  for await (const chunk of response) bytes += chunk.length;
  const seconds = secondsSince(started);
  return {
    url,
    status: response.statusCode,
    bytes,
    seconds,
    bytesPerSecond: seconds > 0 ? Math.round(bytes / seconds) : 0,
    startedAt,
    endedAt: Date.now(),
  };
}

async function statOrNull(endpoint, targetPath) {
  return endpoint.stat({ path: targetPath, allowMissing: true });
}

async function deleteIfPresent(endpoint, targetPath) {
  if (!await statOrNull(endpoint, targetPath).catch(() => null)) return true;
  const result = await endpoint.deletePaths({ paths: [targetPath] });
  return result.every((entry) => entry?.ok === true);
}

const flags = parseArgs();
if (flags.managed || (process.platform !== "win32" && !process.env.WW_CONFIG_DIR)) {
  process.env.WW_PORTAL_PATH = process.env.WW_PORTAL_PATH || repoRoot;
  process.env.WW_HOME_DIR = process.env.WW_HOME_DIR || path.join(repoRoot, ".workwire");
  process.env.WW_CONFIG_DIR = process.env.WW_CONFIG_DIR || path.join(repoRoot, ".workwire", "config");
}

const [
  { loadWwConfig },
  { createRemoteWwClient },
  { createLocalEndpoint },
  { transferSelections },
  { buildWwReleaseInfo },
] = await Promise.all([
  import("../lib/ww-config-store.mjs"),
  import("../lib/ww-client.mjs"),
  import("../lib/ww-endpoint.mjs"),
  import("../lib/ww-transfer.mjs"),
  import("../lib/ww-release.mjs"),
]);

const bytes = Number(flags.bytes || DEFAULT_BYTES);
const minimumRatio = Number(flags["minimum-ratio"] || 0.7);
const downloadUrl = String(flags.url || DEFAULT_DOWNLOAD_URL);
assert(Number.isSafeInteger(bytes) && bytes > 0, "--bytes must be a positive safe integer.");
assert(Number.isFinite(minimumRatio) && minimumRatio > 0 && minimumRatio <= 1, "--minimum-ratio must be in (0, 1].");

const config = await loadWwConfig();
const release = await buildWwReleaseInfo({ baseDir: repoRoot });
const local = createLocalEndpoint({ name: config.service.name, rootPath: config.service.rootPath });
const localService = createRemoteWwClient({
  host: ["0.0.0.0", "::", ""].includes(String(config.service.host || "")) ? "127.0.0.1" : config.service.host,
  port: config.service.port,
  token: config.service.token,
  localMachineId: config.service.machineId,
  localService: true,
  transferTimeoutMs: 0,
});
const remote = createRemoteWwClient({
  ...config.peer,
  localMachineId: config.service.machineId,
  transferTimeoutMs: 0,
});

const runName = `.ww-headroom-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
assert(/^\.ww-headroom-[0-9]+-[a-f0-9]{8}$/u.test(runName), "Unsafe fleet fixture root.");
const localRoot = runName;
const remoteRoot = runName;
let localInfo = null;
let remoteInfo = null;
let control = null;
let postControl = null;
let concurrent = null;
let forwardResult = null;
let reverseResult = null;
let forwardSeconds = 0;
let reverseSeconds = 0;
let expectedHash = "";
let returnedHash = null;
let overlapMilliseconds = 0;
let stage = "connect";
let failure = null;
let cleanupOk = false;

try {
  [localInfo, remoteInfo] = await Promise.all([
    localService.getInfo({ timeoutMs: 5_000 }),
    remote.getInfo({ timeoutMs: 5_000 }),
  ]);
  assert(localInfo.machineId === config.service.machineId, "HINOKI service identity is not pinned.");
  assert(remoteInfo.machineId === config.peer.machineId, "Sakura service identity is not pinned.");
  assert(localInfo.versions?.app === remoteInfo.versions?.app, "The two services are running different releases.");
  if (!flags["allow-source-drift"]) {
    assert(localInfo.versions?.app === release.version, "The fleet is not running the exact source release.");
  }
  assert(localInfo.capabilities?.internetHeadroom === true, "HINOKI does not advertise internet headroom.");
  assert(remoteInfo.capabilities?.internetHeadroom === true, "Sakura does not advertise internet headroom.");

  stage = "standalone-internet-control";
  control = await measureInternetDownload(downloadUrl);
  assert(control.bytes > 0 && control.bytesPerSecond > 0, "Standalone internet control returned no data.");

  stage = "fixture";
  expectedHash = await hashZeroBytes(bytes);
  const sourceDirectory = path.resolve(config.service.rootPath, localRoot, "source");
  const sourceAbsolutePath = path.join(sourceDirectory, "headroom.zero");
  const fixtureAbsoluteRoot = path.resolve(config.service.rootPath, runName);
  assert(
    fixtureAbsoluteRoot.startsWith(`${path.resolve(config.service.rootPath)}${path.sep}`)
      && sourceAbsolutePath.startsWith(`${fixtureAbsoluteRoot}${path.sep}`),
    "Headroom fixture escaped the WorkWire root.",
  );
  await fs.mkdir(sourceDirectory, { recursive: true });
  const handle = await fs.open(sourceAbsolutePath, "wx", 0o600);
  try {
    await handle.truncate(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }

  const sourcePath = path.posix.join(localRoot, "source", "headroom.zero");
  const remoteDestinationDirectory = path.win32.join(remoteRoot, "destination");
  await remote.createDirectory({ path: remoteDestinationDirectory });

  stage = "hinoki-to-sakura-seed";
  const forwardStarted = process.hrtime.bigint();
  forwardResult = await transferSelections({
    sourceEndpoint: local,
    destinationEndpoint: remote,
    sourcePaths: [sourcePath],
    destinationDir: remoteDestinationDirectory,
    conflictPolicy: "overwrite",
    move: true,
  });
  forwardSeconds = secondsSince(forwardStarted);
  const remoteSourcePath = String(forwardResult.items?.[0]?.targetPath || "");
  assert(forwardResult.items?.[0]?.deletedSource === true, "HINOKI seed source was not deleted.");
  assert(!await statOrNull(local, sourcePath), "HINOKI seed source remains after the move.");
  assert((await statOrNull(remote, remoteSourcePath))?.size === bytes, "Sakura seed size is wrong.");

  stage = "sakura-to-hinoki-with-internet";
  const localReturnDirectory = path.posix.join(localRoot, "returned");
  await local.createDirectory({ path: localReturnDirectory });
  const reverseStartedAt = Date.now();
  const reverseStarted = process.hrtime.bigint();
  const reversePromise = transferSelections({
    sourceEndpoint: remote,
    destinationEndpoint: local,
    sourcePaths: [remoteSourcePath],
    destinationDir: localReturnDirectory,
    conflictPolicy: "overwrite",
    move: true,
  });
  const concurrentPromise = measureInternetDownload(downloadUrl);
  [reverseResult, concurrent] = await Promise.all([reversePromise, concurrentPromise]);
  const reverseEndedAt = Date.now();
  reverseSeconds = secondsSince(reverseStarted);
  const returnedPath = String(reverseResult.items?.[0]?.targetPath || "");
  assert(reverseResult.items?.[0]?.deletedSource === true, "Sakura source was not deleted after the return move.");
  assert(!await statOrNull(remote, remoteSourcePath), "Sakura source remains after the return move.");
  assert((await statOrNull(local, returnedPath))?.size === bytes, "Returned HINOKI size is wrong.");
  overlapMilliseconds = Math.max(0, Math.min(reverseEndedAt, concurrent.endedAt) - Math.max(reverseStartedAt, concurrent.startedAt));
  const shorterOperationMilliseconds = Math.min(
    reverseEndedAt - reverseStartedAt,
    concurrent.endedAt - concurrent.startedAt,
  );
  assert(
    overlapMilliseconds >= shorterOperationMilliseconds * 0.8,
    "Internet control did not substantially overlap the Sakura-to-HINOKI transfer.",
  );

  stage = "post-transfer-internet-control";
  postControl = await measureInternetDownload(downloadUrl);
  assert(postControl.bytes > 0 && postControl.bytesPerSecond > 0, "Post-transfer internet control returned no data.");
  const baselineBytesPerSecond = Math.round((control.bytesPerSecond + postControl.bytesPerSecond) / 2);
  assert(
    concurrent.bytesPerSecond >= baselineBytesPerSecond * minimumRatio,
    `Concurrent internet throughput retained less than ${(minimumRatio * 100).toFixed(0)}% of control.`,
    "ERR_WW_INTERNET_HEADROOM_RATIO",
  );

  stage = "integrity";
  returnedHash = await hashDownload(local, returnedPath);
  assert(returnedHash.bytes === bytes, "Returned HINOKI byte count is wrong.");
  assert(returnedHash.hash === expectedHash, "Returned HINOKI SHA-256 differs from the source fixture.");
} catch (error) {
  failure = error;
} finally {
  try {
    const deleted = await Promise.all([
      deleteIfPresent(local, localRoot),
      deleteIfPresent(remote, remoteRoot),
    ]);
    cleanupOk = deleted.every(Boolean)
      && !await statOrNull(local, localRoot).catch(() => null)
      && !await statOrNull(remote, remoteRoot).catch(() => null);
  } catch (cleanupError) {
    if (!failure) failure = cleanupError;
  }
}

const forwardBytes = Number(forwardResult?.transferredBytes || 0);
const reverseBytes = Number(reverseResult?.transferredBytes || 0);
const baselineBytesPerSecond = control && postControl
  ? Math.round((control.bytesPerSecond + postControl.bytesPerSecond) / 2)
  : Number(control?.bytesPerSecond || 0);
const retainedRatio = concurrent && baselineBytesPerSecond > 0
  ? concurrent.bytesPerSecond / baselineBytesPerSecond
  : 0;
const report = {
  ok: !failure && cleanupOk,
  checkedAt: new Date().toISOString(),
  stage: failure ? stage : "complete",
  release: localInfo?.versions?.app || "",
  sourceRelease: release.version,
  endpoint: config.peer.host,
  fixtureRoot: runName,
  fixture: {
    bytes,
    gibibytes: Number((bytes / 1024 / 1024 / 1024).toFixed(3)),
    sha256: expectedHash,
  },
  policy: {
    localBytesPerSecond: Number(localInfo?.capabilities?.transferRateBytesPerSecond || 0),
    remoteBytesPerSecond: Number(remoteInfo?.capabilities?.transferRateBytesPerSecond || 0),
    minimumInternetRetentionRatio: minimumRatio,
  },
  moves: {
    hinokiToSakura: {
      bytes: forwardBytes,
      seconds: Number(forwardSeconds.toFixed(3)),
      mibPerSecond: mibPerSecond(forwardBytes, forwardSeconds),
      sourceDeleted: forwardResult?.items?.[0]?.deletedSource === true,
    },
    sakuraToHinoki: {
      bytes: reverseBytes,
      seconds: Number(reverseSeconds.toFixed(3)),
      mibPerSecond: mibPerSecond(reverseBytes, reverseSeconds),
      sourceDeleted: reverseResult?.items?.[0]?.deletedSource === true,
    },
  },
  internet: {
    url: downloadUrl,
    control: control ? {
      status: control.status,
      bytes: control.bytes,
      seconds: Number(control.seconds.toFixed(3)),
      bytesPerSecond: control.bytesPerSecond,
    } : null,
    postControl: postControl ? {
      status: postControl.status,
      bytes: postControl.bytes,
      seconds: Number(postControl.seconds.toFixed(3)),
      bytesPerSecond: postControl.bytesPerSecond,
    } : null,
    baselineBytesPerSecond,
    concurrent: concurrent ? {
      status: concurrent.status,
      bytes: concurrent.bytes,
      seconds: Number(concurrent.seconds.toFixed(3)),
      bytesPerSecond: concurrent.bytesPerSecond,
    } : null,
    retainedRatio: Number(retainedRatio.toFixed(3)),
    retainedPercent: Number((retainedRatio * 100).toFixed(1)),
    overlapMilliseconds,
  },
  integrity: {
    returnedBytes: returnedHash?.bytes || 0,
    sha256Matched: returnedHash?.hash === expectedHash && Boolean(expectedHash),
  },
  cleanupOk,
  error: failure ? {
    code: String(failure?.code || "ERR_WW_INTERNET_HEADROOM"),
    message: String(failure?.message || failure),
    causeCode: String(failure?.cause?.code || ""),
  } : null,
};

process.stdout.write(`${JSON.stringify(report, null, flags.json ? 0 : 2)}\n`);
if (!report.ok) process.exitCode = 1;
