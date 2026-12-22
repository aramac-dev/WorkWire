// WorkWire links: keyboard, mouse, clipboard, audio and volume between HINOKI and Sakura.
// Source and documentation: links/README.md. Reached through `ww links` and `hk-pair links`.
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const home = os.homedir();
const source = path.join(home, "WorkWire", "links");
const target = path.join(home, ".cache/workwire-links/target");
const bin = path.join(home, ".local/bin");
const units = ["workwire-input", "workwire-audio"];
export const LINUX_BINS = Object.freeze({ "workwire-input": "workwire-input", "workwire-audio": "workwire-audio" });
export const WINDOWS_BINS = Object.freeze({ "workwire-input-agent.exe": "WorkWire Input", "workwire-audio-agent.exe": "WorkWire Audio" });
// WorkWire's shared disk, as each PC sees it.
const share = { here: "/mnt/workwire-data", there: "D:\\WorkWire-Data" };

const output = (file, args, options = {}) => run(file, args, { timeout: 8000, ...options }).then((r) => r.stdout.trim());
const sha256 = async (file) => createHash("sha256").update(await fs.readFile(file)).digest("hex").toUpperCase();

export function parseVolume(text) {
  const match = /^Volume:\s+([\d.]+)/u.exec(text || "");
  return match ? { percent: Math.round(Number(match[1]) * 100), muted: text.includes("[MUTED]") } : null;
}

export async function linksStatus() {
  const active = (unit) => output("systemctl", ["--user", "is-active", unit]).then((s) => s === "active", () => false);
  const [input, audio, sakura, volume] = await Promise.all([
    ...units.map(active),
    output(path.join(bin, "workwire-input"), ["--check"]).then(() => true, () => false),
    output("wpctl", ["get-volume", "@DEFAULT_AUDIO_SINK@"]).then(parseVolume, () => null),
  ]);
  return { ok: input && audio && sakura, input, audio, sakura, volume };
}

/** Replace each receiver that differs, then make sure its task runs. Keeps the previous exe as .old. */
export function windowsInstallScript(hashes) {
  const steps = Object.entries(hashes).map(([exe, hash]) => `Install '${exe}' '${WINDOWS_BINS[exe]}' '${hash}'`);
  return `$ErrorActionPreference='Stop'; $d='C:\\ProgramData\\WorkWire\\links'
function Install($exe,$task,$hash) {
  $new="${share.there}\\$exe.new"; $old="$d\\$exe"
  if ((Get-FileHash $new).Hash -ne $hash) { throw "$exe arrived damaged" }
  if ((Get-FileHash $old).Hash -ne $hash) {
    Stop-ScheduledTask $task; Get-Process ($exe -replace '\\.exe$','') -ea 0 | Stop-Process -Force; Start-Sleep 1
    Copy-Item $old "$old.old" -Force; Copy-Item $new $old -Force
  }
  Remove-Item $new; Start-ScheduledTask $task; Start-Sleep 1
  "$task $((Get-ScheduledTask $task).State) $((Get-FileHash $old).Hash -eq $hash)"
}
${steps.join("\n")}
`;
}

async function installLinks() {
  const cargo = (args) => run("cargo", ["build", "--release", ...args], { cwd: source, timeout: 600_000, maxBuffer: 1 << 24 });
  await cargo(["--bin", "workwire-input", "--bin", "workwire-audio"]);
  await cargo(["--target", "x86_64-pc-windows-gnu", "--bin", "workwire-input-agent", "--bin", "workwire-audio-agent"]);

  // Receivers first: a newer sender may need them.
  const hashes = {};
  for (const exe of Object.keys(WINDOWS_BINS)) {
    const built = path.join(target, "x86_64-pc-windows-gnu/release", exe);
    hashes[exe] = await sha256(built);
    await fs.copyFile(built, path.join(share.here, `${exe}.new`));
  }
  const script = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "ww-links-")), "install.ps1");
  try {
    await fs.writeFile(script, windowsInstallScript(hashes));
    console.log((await output(process.execPath, [path.join(home, "WorkWire/scripts/hk-pair.mjs"), "ps", script], { timeout: 180_000 }))
      .split("\n").filter((line) => line.startsWith("WorkWire ")).join("\n"));
  } finally {
    await fs.rm(path.dirname(script), { recursive: true, force: true });
  }

  const restart = new Set();
  const place = async (from, to, mode, unit) => {
    const [a, b] = await Promise.all([fs.readFile(from), fs.readFile(to).catch(() => null)]);
    if (b && a.equals(b)) return;
    await fs.mkdir(path.dirname(to), { recursive: true });
    await fs.writeFile(`${to}.new`, a, { mode });
    await fs.rename(`${to}.new`, to);
    if (unit) restart.add(unit);
    console.log(`installed ${to}`);
  };
  for (const [name, unit] of Object.entries(LINUX_BINS)) await place(path.join(target, "release", name), path.join(bin, name), 0o755, unit);
  for (const unit of units) await place(path.join(source, `${unit}.service`), path.join(home, ".config/systemd/user", `${unit}.service`), 0o644, unit);
  await place(path.join(source, "50-sakura-speakers.conf"), path.join(home, ".config/pipewire/pipewire.conf.d/50-sakura-speakers.conf"), 0o644);
  const extension = path.join(home, ".local/share/gnome-shell/extensions/workwire-pointer@aramac.dev");
  if (await fs.readlink(extension).catch(() => null) !== path.join(source, "gnome-extension")) {
    await fs.rm(extension, { force: true });
    await fs.symlink(path.join(source, "gnome-extension"), extension);
    console.log(`linked ${extension}`);
  }
  await output("systemctl", ["--user", "daemon-reload"]);
  await output("systemctl", ["--user", "enable", ...units]);
  for (const unit of units) await output("systemctl", ["--user", restart.has(unit) ? "restart" : "start", unit]);
}

export async function runLinks([action = "status"] = []) {
  if (process.platform !== "linux") throw new Error("ww links runs on the Linux PC of the pair.");
  if (action === "install") await installLinks();
  else if (action === "restart") await output("systemctl", ["--user", "restart", ...units]);
  else if (action !== "status") throw new Error("ww links [status|install|restart]");
  if (action !== "status") await new Promise((resolve) => { setTimeout(resolve, 2500); });
  const status = await linksStatus();
  console.log(JSON.stringify(status));
  if (!status.ok) process.exitCode = 1;
}
