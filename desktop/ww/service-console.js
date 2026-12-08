"use strict";

// The ARAMAC six-dot braille spinner (Scripts/lib/ui.sh), turning at 10 Hz.
const SPINNER_FRAMES = Object.freeze(["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]);
const SPINNER_INTERVAL_MS = 100;
const ICONS = Object.freeze({ ok: "✓", info: "→", warn: "▲", error: "✖", bullet: "•" });
const MAX_ROWS = 300;
const MEBIBYTE = 1024 * 1024;

const state = {
  supervisor: null,
  service: null,
  peer: null,
  configuredPort: 4851,
  standby: false,
};
let spinnerIndex = 0;
let spinnerTimer = null;
// One live row per recurring line (the host's smart counter key): a repeat
// updates its count and moves to the bottom, even with other lines between.
const rowsByKey = new Map();
const HEAT_STEPS = Object.freeze([3, 10, 100]);

const $ = (id) => document.getElementById(id);

function formatElapsed(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, "0")}m`;
  if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  return `${seconds}s`;
}

function formatClock(at) {
  const date = new Date(at);
  return [date.getHours(), date.getMinutes(), date.getSeconds()].map((part) => String(part).padStart(2, "0")).join(":");
}

function formatRate(bytesPerSecond) {
  const value = bytesPerSecond / MEBIBYTE;
  return `${Number.isInteger(value) ? value : value.toFixed(1)} MiB/s`;
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function serviceRow(tone, label, value, valueClass = "") {
  const row = element("li", `row tone-${tone}`);
  row.append(element("span", "row-icon", ICONS[tone]));
  const text = element("span", "row-text");
  text.append(element("span", "row-label", `${label}: `));
  const valueNode = element("span", `row-value ${valueClass}`.trim(), value);
  text.append(valueNode);
  text.title = `${label}: ${value}`;
  row.append(text, element("span", "row-meta", ""));
  return row;
}

function renderService() {
  const rows = $("service-rows");
  const { service, peer, configuredPort, supervisor } = state;
  const items = [];
  if (service) {
    items.push(serviceRow("ok", "Machine", `${service.name || "WorkWire"} · port ${service.port}`));
    if (service.version) items.push(serviceRow("ok", "Release", service.version, "is-version"));
    items.push(service.transferRateBytesPerSecond > 0
      ? serviceRow("ok", "Transfers", `governed · ${formatRate(service.transferRateBytesPerSecond)}`)
      : serviceRow("warn", "Transfers", "ungoverned"));
  } else {
    const waiting = !supervisor || ["starting", "restarting"].includes(supervisor.state);
    items.push(serviceRow(waiting ? "bullet" : "error", "Machine", `not answering on port ${configuredPort}`, "is-quiet"));
  }
  items.push(peer
    ? serviceRow("info", "Peer", `${peer.label} · ${peer.host}:${peer.port}`)
    : serviceRow("bullet", "Peer", "not paired", "is-quiet"));
  rows.replaceChildren(...items);
  $("titlebar-machine").textContent = service?.name ? `${service.name} service` : "service";
}

function liveStatus() {
  const { supervisor, service, configuredPort, standby } = state;
  const now = Date.now();
  if (!supervisor || supervisor.state === "starting" || supervisor.state === "idle") {
    return { spinning: true, text: "Starting the file service", meta: "" };
  }
  if (supervisor.state === "restarting") {
    const seconds = Math.max(0, Math.ceil((supervisor.restartAt - now) / 1000));
    return { spinning: true, text: "Restarting the file service", meta: `· in ${seconds}s` };
  }
  if (supervisor.state === "stopping") return { spinning: true, text: "Stopping the file service", meta: "" };
  if (supervisor.state === "stopped") return { spinning: false, tone: "error", text: "File service stopped", meta: "" };
  const uptime = supervisor.startedAt ? `· ${formatElapsed(now - supervisor.startedAt)}` : "";
  if (standby) return { spinning: true, text: `Waiting for port ${configuredPort}`, meta: uptime };
  if (!service) return { spinning: true, text: "Starting the file service", meta: uptime };
  return { spinning: true, text: `${service.name || "WorkWire"} standing by`, meta: uptime };
}

function renderLive() {
  const status = liveStatus();
  const row = $("live-row");
  row.className = `row row-live tone-${status.tone || "note"}`;
  const icon = $("live-icon");
  icon.classList.toggle("spinner", status.spinning);
  if (!status.spinning) icon.textContent = ICONS[status.tone || "bullet"];
  $("live-text").textContent = status.text;
  $("live-text").title = status.text;
  $("live-meta").textContent = status.meta;
  if (status.spinning && !spinnerTimer && document.visibilityState === "visible") startSpinner();
  if (!status.spinning) stopSpinner();
}

function startSpinner() {
  stopSpinner();
  spinnerTimer = setInterval(() => {
    spinnerIndex = (spinnerIndex + 1) % SPINNER_FRAMES.length;
    const icon = $("live-icon");
    if (icon.classList.contains("spinner")) icon.textContent = SPINNER_FRAMES[spinnerIndex];
    if (spinnerIndex === 0) renderLive();
  }, SPINNER_INTERVAL_MS);
}

function stopSpinner() {
  if (spinnerTimer) clearInterval(spinnerTimer);
  spinnerTimer = null;
}

function trackStandby(line) {
  if (/standing by to take it over/i.test(line.text)) state.standby = true;
  if (/took over service port|listening on|service ready/i.test(line.text)) state.standby = false;
}

function appendLine(line) {
  trackStandby(line);
  const list = $("log-rows");
  const pinned = list.scrollHeight - list.scrollTop - list.clientHeight < 24;
  const key = line.key || `${line.tone}\u0000${line.text}`;
  let entry = rowsByKey.get(key);
  if (!entry || !entry.node.isConnected) {
    const node = element("li", "row");
    const icon = element("span", "row-icon");
    const text = element("span", "row-text");
    const label = element("span", "row-message");
    const repeat = element("span", "repeat", "");
    text.append(label, repeat);
    const meta = element("span", "row-meta");
    node.append(icon, text, meta);
    node.dataset.key = key;
    entry = { node, icon, text, label, repeat, meta, count: 0, firstAt: line.firstAt || line.at };
    rowsByKey.set(key, entry);
  }
  // The host sends the authoritative running total; an older host sends
  // plain lines, which count one each.
  entry.count = Number(line.count) > 0 ? Number(line.count) : entry.count + 1;
  entry.firstAt = line.firstAt || entry.firstAt || line.at;
  const tone = ICONS[line.tone] ? line.tone : "info";
  const heat = HEAT_STEPS.filter((step) => entry.count >= step).length;
  entry.node.className = `row tone-${tone} heat-${heat}`;
  entry.icon.textContent = ICONS[tone];
  entry.label.textContent = line.text;
  entry.repeat.textContent = entry.count > 1
    ? ` ×${entry.count}${line.at - entry.firstAt >= 1000 ? ` · ${formatElapsed(line.at - entry.firstAt)}` : ""}`
    : "";
  entry.text.title = entry.count > 1
    ? `${line.text}\nSeen ${entry.count} times since ${formatClock(entry.firstAt)}, last at ${formatClock(line.at)}.`
    : line.text;
  entry.meta.textContent = formatClock(line.at);
  list.append(entry.node);
  while (list.children.length > MAX_ROWS) {
    const oldest = list.firstElementChild;
    rowsByKey.delete(oldest.dataset.key);
    oldest.remove();
  }
  if (pinned) list.scrollTop = list.scrollHeight;
}

function applyUpdate(update = {}) {
  if ("supervisor" in update) state.supervisor = update.supervisor;
  if ("service" in update) state.service = update.service;
  if ("peer" in update) state.peer = update.peer;
  if ("configuredPort" in update) state.configuredPort = update.configuredPort || state.configuredPort;
  if (update.line) appendLine(update.line);
  if ("service" in update || "peer" in update || "supervisor" in update) renderService();
  renderLive();
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") renderLive();
  else stopSpinner();
});

async function boot() {
  const bridge = window.wwServiceConsole;
  renderService();
  renderLive();
  if (!bridge) return;
  // Hold live updates until the snapshot lands so no line is shown twice or
  // out of order.
  let lastLineId = 0;
  let pending = [];
  const accept = (update) => {
    if (update?.line) {
      if (update.line.id <= lastLineId) return;
      lastLineId = update.line.id;
    }
    applyUpdate(update);
  };
  bridge.onUpdate((update) => (pending ? pending.push(update) : accept(update)));
  const snapshot = await bridge.getState();
  for (const line of snapshot?.lines || []) {
    appendLine(line);
    lastLineId = Math.max(lastLineId, line.id || 0);
  }
  applyUpdate({
    supervisor: snapshot?.supervisor || null,
    service: snapshot?.service || null,
    peer: snapshot?.peer || null,
    configuredPort: snapshot?.configuredPort,
  });
  const queued = pending;
  pending = null;
  for (const update of queued) accept(update);
}

void boot();
