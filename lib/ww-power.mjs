// Wake Sakura from full off, hibernation or sleep, and put it away again.
// Reached through `hk-pair wake`, `hk-pair off` and `hk-pair sleep`. Two independent ways on:
// the LAN magic packet (sleep and hibernation) and Intel AMT (also full off).
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PACKET_EVERY_MS = 3000;
const AMT_AFTER_MS = 9000;
const AMT_EVERY_MS = 20_000;

/**
 * isUp() is the proof: the stable recovery agent answers. `via` limits the way
 * on to "wol" or "amt" for a test; "auto" adds AMT when packets do not help.
 */
export async function wakeMachine({ isUp, amt, sendPacket, via = "auto", timeoutMs = 180_000, now = Date.now, wait = pause, log = () => {}, beforeSignal = async () => {} }) {
  const started = now();
  const seconds = () => Math.round((now() - started) / 1000);
  const readState = () => amt.getPowerState().catch(() => null);
  if (await isUp()) return { ok: true, already: true, seconds: 0 };
  const from = await readState();
  log(from === "on" ? "Sakura has power but does not answer yet; waiting for it." : `Sakura is ${from || "not answering"}; waking it.`);
  // A machine already starting was turned on by a person.
  if (from !== "on") await beforeSignal();
  let state = from;
  let poweredBy = null;
  let packetAt = -Infinity;
  let amtAt = -Infinity;
  let last = null;
  let amtError = null;
  while (now() - started < timeoutMs) {
    if (state !== "on") {
      const elapsed = now() - started;
      if (via !== "amt" && elapsed - packetAt >= PACKET_EVERY_MS) {
        await sendPacket();
        packetAt = elapsed;
        last ??= "wol";
      }
      // From full off this firmware ignores packets, so AMT does not wait there.
      if (via === "amt" || (via === "auto" && (state === "off" || elapsed >= AMT_AFTER_MS))) {
        if (elapsed - amtAt >= AMT_EVERY_MS) {
          amtAt = elapsed;
          await amt.powerOn().then(() => { last = "amt"; amtError = null; }, (error) => { amtError = error.message; });
        }
      }
    }
    await wait(1500);
    state = await readState();
    if (state === "on" && from !== "on" && !poweredBy) {
      poweredBy = { by: last, seconds: seconds() };
      log(`Power on after ${poweredBy.seconds} s (${last}); waiting for Windows.`);
    }
    if (await isUp()) {
      return { ok: true, from, by: poweredBy?.by ?? last, ...(poweredBy ? { powerSeconds: poweredBy.seconds } : {}), seconds: seconds() };
    }
  }
  return { ok: false, from, state, by: poweredBy?.by ?? null, ...(amtError ? { amtError } : {}), seconds: seconds() };
}

/** Why Sakura should stay awake, or "" when nobody is using it. `idle` is what windows/sakura-idle.ps1 prints between brackets. */
export function reasonToStayAwake({ roomJobs = 0, idle, idleFor = 10 }) {
  if (roomJobs > 0) return `the build room is compiling (${roomJobs} job(s))`;
  if (idle === "nobody") return "";
  if (!/^\d+$/u.test(idle ?? "")) return "it did not say when it was last used";
  return Number(idle) < idleFor ? `someone used it ${idle} min ago` : "";
}

export async function waitUntilAsleep({ isUp, amt, timeoutMs = 150_000, now = Date.now, wait = pause }) {
  const started = now();
  let state = null;
  while (now() - started < timeoutMs) {
    await wait(2000);
    state = await amt.getPowerState().catch(() => null);
    if (state && state !== "on") return { ok: true, state, seconds: Math.round((now() - started) / 1000) };
    if (state === null && !(await isUp())) return { ok: true, state: "not answering", seconds: Math.round((now() - started) / 1000) };
  }
  return { ok: false, state, seconds: Math.round((now() - started) / 1000) };
}
