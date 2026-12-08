import { createRequire } from "node:module";
import nodeFs from "node:fs";

// Portal files are plain bytes. Inside Electron (HINOKI hosts `ww serve` in
// its desk) the patched `fs` treats every `*.asar` file as an archive, so a
// Portal that merely contains an app.asar would list as a directory, and a
// partial one throws "Invalid package" and fails the whole mirror scan.
// Electron ships the unpatched module as `original-fs`; plain Node has no
// asar support, so its own `fs` already is the raw one.
const require = createRequire(import.meta.url);

function loadRawFs(versions = process.versions) {
  if (!versions?.electron) return nodeFs;
  try {
    return require("original-fs");
  } catch {
    return nodeFs;
  }
}

export const rawFs = loadRawFs();
export const rawFsp = rawFs.promises;
export const WW_RAW_FS_IS_ORIGINAL = rawFs !== nodeFs;
