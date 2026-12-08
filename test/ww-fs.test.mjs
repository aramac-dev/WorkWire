import assert from "node:assert/strict";
import nodeFs from "node:fs";
import fs from "node:fs/promises";
import test from "node:test";

import { rawFs, rawFsp, WW_RAW_FS_IS_ORIGINAL } from "../lib/ww-raw-fs.mjs";

test("Portal file modules read raw bytes, never Electron's asar view", async () => {
  // Plain Node has no asar support, so its fs already is the raw one.
  assert.equal(rawFs, nodeFs);
  assert.equal(rawFsp, nodeFs.promises);
  assert.equal(WW_RAW_FS_IS_ORIGINAL, false);
  const rawFsSource = await fs.readFile(new URL("../lib/ww-raw-fs.mjs", import.meta.url), "utf8");
  assert.match(rawFsSource, /require\("original-fs"\)/u);
  // HINOKI hosts `ww serve` in Electron: a partial app.asar in the Portal
  // threw "Invalid package" and failed every mirror scan.
  for (const file of ["../lib/ww-fs.mjs", "../lib/ww-mirror.mjs"]) {
    const source = await fs.readFile(new URL(file, import.meta.url), "utf8");
    assert.match(source, /^import \{ rawFs as fs, rawFsp as fsp \} from "\.\/ww-raw-fs\.mjs";$/mu, file);
    assert.doesNotMatch(source, /from "node:fs(?:\/promises)?";/u, file);
  }
});
