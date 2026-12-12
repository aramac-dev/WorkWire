// Single-threaded metadata walk, off the controller's event loop. Avoid
// thousands of promises, threadpool wakeups and HTTP calls per observation.
import { parentPort, workerData } from "node:worker_threads";
import path from "node:path";
import { rawFs as fs } from "./ww-raw-fs.mjs";
import { isWwTemporaryBasename, WW_INTERNAL_PORTAL_BASENAMES } from "./ww-fs.mjs";

function observe({ rootPath, prefixes }) {
  const root = fs.realpathSync.native(rootPath);
  const pending = [""];
  const rows = [];
  for (const parent of pending) {
    const dir = path.join(root, parent);
    if (fs.realpathSync.native(dir) !== dir) throw new Error("Mirror directory changed during scan.");
    for (const name of fs.readdirSync(dir)) {
      if (!parent && (WW_INTERNAL_PORTAL_BASENAMES.includes(name)
        || prefixes.some((prefix) => name.startsWith(prefix)))) continue;
      if (isWwTemporaryBasename(name)) continue;
      const rel = parent ? parent + "/" + name : name;
      const s = fs.lstatSync(path.join(dir, name));
      if (s.isDirectory()) {
        pending.push(rel);
        rows.push([rel, "directory", 0, Math.round(s.mtimeMs)]);
      } else if (s.isFile()) rows.push([rel, "file", s.size, Math.round(s.mtimeMs)]);
    }
  }
  return rows;
}

if (parentPort && workerData?.mirrorWorker) parentPort.on("message", () => {
  try { parentPort.postMessage({ rows: observe(workerData) }); }
  catch (error) { parentPort.postMessage({ error: error.message }); }
});
