// Identity of an installed recovery-agent runtime. Both installers copy the
// whole lib/ tree, but only the agent's static import closure decides what it
// executes, so the hash covers exactly those modules: an installed agent and
// the source checkout yield the same value only when they run the same code.
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const WW_RECOVERY_RUNTIME_HASH_VERSION = "ww-recovery-runtime-v1";
const ENTRY = "recovery/ww-recovery-agent.mjs";
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["'](\.{1,2}\/[^"']+\.m?js)["']/gu;

export async function computeRecoveryRuntimeIdentity(
  libDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
) {
  const root = path.resolve(libDir);
  const pending = [ENTRY];
  const sources = new Map();
  while (pending.length) {
    const relative = pending.pop();
    if (sources.has(relative)) continue;
    const content = await fs.readFile(path.join(root, relative));
    sources.set(relative, content);
    for (const match of content.toString("utf8").matchAll(SPECIFIER)) {
      const target = path.relative(root, path.resolve(root, path.dirname(relative), match[1]));
      if (!target.startsWith("..") && !path.isAbsolute(target)) pending.push(target.split(path.sep).join("/"));
    }
  }
  const files = [...sources.keys()].sort();
  const hash = createHash("sha256").update(WW_RECOVERY_RUNTIME_HASH_VERSION).update("\0");
  for (const file of files) hash.update(file).update("\0").update(sources.get(file)).update("\0");
  return { hashVersion: WW_RECOVERY_RUNTIME_HASH_VERSION, hash: hash.digest("hex"), files: files.length };
}
