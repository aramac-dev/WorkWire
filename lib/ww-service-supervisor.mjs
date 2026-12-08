import { spawn } from "node:child_process";
import { classifyWwTerminalMessage, sanitiseWwTerminalText } from "./ww-terminal.mjs";

// Supervises one hidden `ww serve` child for the tray service console. The
// child owns no console window; its output is relayed line by line. The host
// holds the child's stdin open: closing it (or the host dying) asks the child
// to shut down cleanly, so it is never orphaned on the canonical port.

export const WW_SERVICE_SUPERVISOR_STATES = Object.freeze([
  "idle",
  "starting",
  "running",
  "restarting",
  "stopping",
  "stopped",
]);

// Tone for one relayed service line, in the console grammar: ok, info, warn,
// or error. Standing by for this machine's own port is a warning, not a fault.
export function classifyWwServiceLine(text = "") {
  const clean = sanitiseWwTerminalText(text).trim();
  if (/standing by to take it over/iu.test(clean)) return { tone: "warn", text: clean };
  const tone = classifyWwTerminalMessage(clean);
  return { tone: tone === "ready" ? "ok" : tone, text: clean };
}

function createLineSplitter(emit) {
  let pending = "";
  return {
    push(chunk) {
      pending += String(chunk);
      const parts = pending.split(/\r?\n/u);
      pending = parts.pop() ?? "";
      for (const part of parts) {
        if (part.trim()) emit(part);
      }
    },
    flush() {
      if (pending.trim()) emit(pending);
      pending = "";
    },
  };
}

export function createWwServiceSupervisor({
  command,
  args = [],
  cwd = process.cwd(),
  env = process.env,
  spawnImpl = spawn,
  onLine = () => {},
  onState = () => {},
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
  nowImpl = Date.now,
  minRestartDelayMs = 1_000,
  maxRestartDelayMs = 30_000,
  stableAfterMs = 60_000,
  stopGraceMs = 5_000,
} = {}) {
  if (!command) throw new Error("A service command is required.");

  let child = null;
  let state = "idle";
  let startedAt = 0;
  let restarts = 0;
  let restartDelayMs = minRestartDelayMs;
  let restartTimer = null;
  let restartAt = 0;
  let lastExit = null;
  let wanted = false;
  let exitWaiters = [];

  const snapshot = () => Object.freeze({
    state,
    pid: child?.pid || 0,
    startedAt,
    restarts,
    restartAt,
    lastExit,
  });

  const setState = (next) => {
    state = next;
    onState(snapshot());
  };

  const scheduleRestart = () => {
    restartAt = nowImpl() + restartDelayMs;
    setState("restarting");
    restartTimer = setTimeoutImpl(() => {
      restartTimer = null;
      restartAt = 0;
      if (wanted) launch();
    }, restartDelayMs);
    restartTimer?.unref?.();
    restartDelayMs = Math.min(maxRestartDelayMs, restartDelayMs * 2);
  };

  const launch = () => {
    setState("starting");
    let spawned;
    try {
      spawned = spawnImpl(command, args, {
        cwd,
        env: { ...env, WW_SERVICE_EXIT_WITH_STDIN: "1" },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      lastExit = { code: null, signal: null, error: String(error?.message || error), at: nowImpl() };
      onLine({ stream: "stderr", text: `WorkWire service failed to start: ${lastExit.error}`, at: nowImpl() });
      if (wanted) scheduleRestart();
      return;
    }
    child = spawned;
    startedAt = nowImpl();
    const stdoutLines = createLineSplitter((text) => onLine({ stream: "stdout", text, at: nowImpl() }));
    const stderrLines = createLineSplitter((text) => onLine({ stream: "stderr", text, at: nowImpl() }));
    spawned.stdout?.setEncoding?.("utf8");
    spawned.stderr?.setEncoding?.("utf8");
    spawned.stdout?.on("data", (chunk) => stdoutLines.push(chunk));
    spawned.stderr?.on("data", (chunk) => stderrLines.push(chunk));
    spawned.stdin?.on?.("error", () => {});
    let settled = false;
    const settle = (code, signal, error = "") => {
      if (settled) return;
      settled = true;
      stdoutLines.flush();
      stderrLines.flush();
      const ranMs = nowImpl() - startedAt;
      if (child === spawned) child = null;
      lastExit = { code, signal, error, at: nowImpl() };
      if (ranMs >= stableAfterMs) restartDelayMs = minRestartDelayMs;
      const waiters = exitWaiters;
      exitWaiters = [];
      for (const resolve of waiters) resolve();
      if (wanted) {
        restarts += 1;
        scheduleRestart();
      } else {
        setState("stopped");
      }
    };
    spawned.once("error", (error) => settle(null, null, String(error?.message || error)));
    spawned.once("close", (code, signal) => settle(code, signal));
    setState("running");
  };

  const waitForExit = () => (child ? new Promise((resolve) => exitWaiters.push(resolve)) : Promise.resolve());

  return {
    start() {
      if (wanted) return snapshot();
      wanted = true;
      restartDelayMs = minRestartDelayMs;
      launch();
      return snapshot();
    },

    async stop() {
      wanted = false;
      if (restartTimer) {
        clearTimeoutImpl(restartTimer);
        restartTimer = null;
        restartAt = 0;
      }
      if (!child) {
        if (state !== "stopped") setState("stopped");
        return;
      }
      const current = child;
      setState("stopping");
      const exited = waitForExit();
      // Closing stdin is the graceful request; Windows has no SIGTERM handler
      // path, so a forced kill is only the fallback after the grace period.
      try { current.stdin?.end(); } catch {}
      const forceTimer = setTimeoutImpl(() => {
        try { current.kill(); } catch {}
      }, stopGraceMs);
      await exited;
      clearTimeoutImpl(forceTimer);
    },

    async restart() {
      await this.stop();
      return this.start();
    },

    getState: snapshot,
  };
}
