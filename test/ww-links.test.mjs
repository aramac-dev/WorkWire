import assert from "node:assert/strict";
import fs from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { LINUX_BINS, WINDOWS_BINS, parseVolume, windowsInstallScript } from "../lib/ww-links.mjs";

const links = fileURLToPath(new URL("../links/", import.meta.url));

test("volume text from wpctl", () => {
  assert.deepEqual(parseVolume("Volume: 0.80\n"), { percent: 80, muted: false });
  assert.deepEqual(parseVolume("Volume: 1.25 [MUTED]\n"), { percent: 125, muted: true });
  assert.equal(parseVolume("Translate ID error"), null);
});

test("every link program has its source and unit", async () => {
  for (const name of [...Object.keys(LINUX_BINS), ...Object.keys(WINDOWS_BINS)]) {
    await fs.access(`${links}src/bin/${name.replace(/\.exe$/u, "")}.rs`);
  }
  for (const [name, unit] of Object.entries(LINUX_BINS)) {
    assert.match(await fs.readFile(`${links}${unit}.service`, "utf8"), new RegExp(`ExecStart=%h/\\.local/bin/${name}\\n`, "u"));
  }
});

test("Sakura's installer checks each hash and names each task", () => {
  const script = windowsInstallScript({ "workwire-audio-agent.exe": "ABC" });
  assert.match(script, /^Install 'workwire-audio-agent\.exe' 'WorkWire Audio' 'ABC'$/mu);
  assert.doesNotMatch(script, /workwire-input-agent/u);
  assert.match(script, /\$d='C:\\ProgramData\\WorkWire\\links'/u);
});

test("link builds stay out of the mirrored checkout", async () => {
  assert.match(await fs.readFile(`${links}.cargo/config.toml`, "utf8"), /target-dir = "\.\.\/\.\.\/\.cache\//u);
});
